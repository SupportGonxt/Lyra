import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// A route's handler decides who may call it; the generated SDK tells integrators which permission to
// ask for. When those disagree the document is a lie: `POST /v1/signal/creatives/{id}/publish` was
// published as needing `signal:creatives:approve`, but the handler had been changed to
// `signal:creatives:publish` because approving and publishing are separate acts held by different
// roles — so an integrator granted exactly what the SDK asked for was still refused.
//
// This compares the permission literal in the handler against the permission in the committed SDK
// metadata, which is the only place integrators read it from.

const API_SRC = dirname(fileURLToPath(import.meta.url));
const REPO = join(API_SRC, "..", "..", "..");
const INDEX = readFileSync(join(API_SRC, "index.ts"), "utf8");
const SDK = readFileSync(join(REPO, "packages/sdk/src/generated.ts"), "utf8");

/** `POST /v1/x/{id}` -> the permission the SDK states, or null when the document states none. */
const documented = new Map<string, string | null>();
for (const line of SDK.split("\n")) {
  const m = /^\s*"([A-Z]+) ([^"]+)": \{ tag: .*?permission: "([^"]+)"/.exec(line);
  if (m) documented.set(`${m[1]} ${m[2]}`, m[3]!);
  const bare = /^\s*"([A-Z]+) ([^"]+)": \{ tag: .*?\},$/.exec(line);
  if (bare && !m) documented.set(`${bare[1]} ${bare[2]}`, null);
}

function routerFiles(): Map<string, string> {
  const found = new Map<string, string>();
  for (const m of INDEX.matchAll(/import\s*\{([^}]+)\}\s*from\s*"\.\/([\w./-]+)\.js"/g)) {
    for (const raw of m[1]!.split(",")) {
      const name = raw.trim().split(/\s+as\s+/).pop();
      if (name) found.set(name, join(API_SRC, `${m[2]!}.ts`));
    }
  }
  return found;
}

/** The body of a named handler (`const updateSpend = async …`) when the route passes an identifier. */
function namedHandler(body: string, name: string): string {
  const start = body.search(new RegExp(String.raw`(?:export )?(?:async )?function ${name}\s*\(|(?:export )?const ${name}\s*=`));
  if (start < 0) return "";
  const next = body.slice(start + 1).search(/\n(?:export )?(?:async )?function\s|\nexport const |\nconst /);
  return next < 0 ? body.slice(start) : body.slice(start, start + 1 + next);
}

interface Claim {
  key: string;
  where: string;
  /** Literal permissions the comparison below can read. */
  permissions: string[];
  /** True when the handler (or its named function) calls require_/requireAny at all, even with a
   *  permission the parser cannot read: `requireAny(ctx.actor, AI_INVOKE, …)`, or a template like
   *  `${agent.module}:ai:invoke`. Those are inline checks, not delegations. */
  hasCheck: boolean;
}

function claims(): Claim[] {
  const files = routerFiles();
  const out: Claim[] = [];
  for (const mount of INDEX.matchAll(/app\.route\(\s*"([^"]+)"\s*,\s*(\w+)/g)) {
    const [prefix, variable] = [mount[1]!, mount[2]!];
    const file = files.get(variable);
    if (!file) continue;
    const body = readFileSync(file, "utf8");
    const marks = [...body.matchAll(new RegExp(String.raw`\b${variable}\.(get|post|put|patch|delete)\(\s*"([^"]*)"`, "g"))];
    for (const [i, mark] of marks.entries()) {
      const end = marks[i + 1]?.index ?? body.length;
      const segment = body.slice(mark.index!, end);
      const path = mark[2]! === "" || mark[2] === "/" ? prefix : `${prefix.replace(/\/$/, "")}/${mark[2]!.replace(/^\//, "")}`;
      const key = `${mark[1]!.toUpperCase()} ${path.replace(/:(\w+)/g, "{$1}")}`;
      // The permission may sit in the inline handler or in a handler passed by name.
      let scope = segment;
      const named = /,\s*(\w+)\s*\)\s*;/.exec(segment);
      if (named && !/require_?\(/.test(segment)) {
        const fn = namedHandler(body, named[1]!);
        if (fn) scope = fn;
      }
      const permissions = [...scope.matchAll(/require_?\(\s*ctx\.actor,\s*"([^"]+)"/g)].map((m) => m[1]!)
        .concat([...scope.matchAll(/requireAny\(\s*ctx\.actor,\s*\[([^\]]+)\]/g)].flatMap((m) => [...m[1]!.matchAll(/"([^"]+)"/g)].map((p) => p[1]!)));
      const hasCheck =
        permissions.length > 0 || /require_?\(\s*ctx\.actor,/.test(scope) || /requireAny\(\s*ctx\.actor,/.test(scope);
      out.push({ key, where: file.slice(API_SRC.length + 1), permissions, hasCheck });
    }
  }
  return out;
}

describe("the permission the SDK states is the one the handler enforces", () => {
  const all = claims();
  const checked = all.filter((c) => c.permissions.length > 0 && documented.has(c.key));

  it("resolved most routes rather than passing on a handful", () => {
    expect(checked.length).toBeGreaterThan(250);
  });

  it("agrees on every route, including the ones that changed capability after the doc was written", () => {
    const wrong = checked
      .filter((c) => {
        const stated = documented.get(c.key) ?? null;
        return stated !== null && !c.permissions.includes(stated);
      })
      .map((c) => `${c.key}: document says ${documented.get(c.key) ?? "none"}, handler enforces ${c.permissions.join(" | ")} (${c.where})`);
    expect(wrong.join("\n")).toBe("");
  });

  it("states a permission wherever the handler requires one", () => {
    const silent = all
      .filter((c) => c.hasCheck)
      .filter((c) => documented.has(c.key) && documented.get(c.key) === null)
      .map((c) => `${c.key} (${c.where})`);
    expect(silent).toEqual([]);
  });
});

// The other direction: a route whose document names a permission but whose handler does not write one
// in its own body. Those are the 19 that delegate the decision to a helper, an engine or middleware —
// read and confirmed one by one. Left unnamed they would be invisible: deleting the helper's check
// would keep this file green. Naming them here makes every delegated gate a deliberate entry, and the
// stale-entry test below keeps the list from outliving the code.
const DELEGATED = new Map<string, string>([
  // SCIM: every operation is gated inside the engines/scim.ts function the route calls.
  ["GET /v1/scim/v2/Users", "listUsers -> require_ core:users:read (engines/scim.ts:73)"],
  ["POST /v1/scim/v2/Users", "createUser -> require_ core:users:create (engines/scim.ts:136)"],
  ["GET /v1/scim/v2/Users/{id}", "getUser -> require_ core:users:read (engines/scim.ts:87)"],
  ["PUT /v1/scim/v2/Users/{id}", "replaceUser -> require_ core:users:update (engines/scim.ts:189)"],
  ["PATCH /v1/scim/v2/Users/{id}", "patchUser -> require_ core:users:update (engines/scim.ts:208)"],
  ["DELETE /v1/scim/v2/Users/{id}", "deactivateUser -> require_ core:users:update (engines/scim.ts:234)"],
  ["GET /v1/scim/v2/Groups", "listGroups -> require_ core:roles:read (engines/scim.ts:267)"],
  ["GET /v1/scim/v2/Groups/{id}", "getGroup -> require_ core:roles:read (engines/scim.ts:278)"],
  ["PATCH /v1/scim/v2/Groups/{id}", "patchGroup -> require_ core:roles:assign (engines/scim.ts:294)"],
  // AI kill switch: the helper requires the permission that matches the direction of travel.
  ["POST /v1/ai/pause", "setAiPaused(c, true) -> require_ ai:killswitch:use (routes/ai.ts:618)"],
  ["POST /v1/ai/resume", "setAiPaused(c, false) -> require_ ai:agents:write (routes/ai.ts:618)"],
  // The report joins a plan with journal actuals on purpose, so the helper demands both grants; the
  // document carries the budgets one, and its summary names the journal one.
  ["GET /v1/ledger/reports/budget-vs-actual", "requireBudgetRead -> require_ ledger:budgets:read AND ledger:journals:read (routes/ledger.ts:507)"],
  ["POST /v1/signal/autopilot/pause", "setAutopilotPaused -> require_ signal:autopilot:pause (routes/signal.ts:541)"],
  ["POST /v1/signal/autopilot/resume", "setAutopilotPaused -> require_ signal:autopilot:pause (routes/signal.ts:541)"],
  // Any of three reads: can(...).some(...), then a ForbiddenError naming the first.
  ["GET /v1/scout/config", "can().some(scout:signals:read | scout:data_products:read | scout:panel_bench:read) (routes/scout.ts:249)"],
  // The engine, not the route, owns the onboarding grant.
  ["POST /v1/staff/users/{id}/onboarding", "startStaffOnboarding -> require_ core:onboarding:write (engines/staff.ts:223)"]
]);

describe("a documented permission is enforced somewhere, and the delegations are named", () => {
  const all = claims();
  const delegated = all.filter((c) => !c.hasCheck && documented.has(c.key) && documented.get(c.key) !== null);

  it("has a named delegation for every route that does not state its own check", () => {
    const anonymous = delegated.filter((c) => !DELEGATED.has(c.key)).map((c) => `${c.key} (${c.where})`);
    expect(anonymous.join("\n")).toBe("");
  });

  it("keeps no delegation whose route is gone or now states its own check", () => {
    const byKey = new Map(all.map((c) => [c.key, c]));
    const stale = [...DELEGATED.keys()].filter((key) => {
      const route = byKey.get(key);
      return !route || route.hasCheck || documented.get(key) === null || !documented.has(key);
    });
    expect(stale.join("\n")).toBe("");
  });
});
