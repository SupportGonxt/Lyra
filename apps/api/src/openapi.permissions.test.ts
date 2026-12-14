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
  permissions: string[];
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
      out.push({ key, where: file.slice(API_SRC.length + 1), permissions });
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
    const silent = checked.filter((c) => documented.get(c.key) === null).map((c) => `${c.key} (${c.where})`);
    expect(silent).toEqual([]);
  });
});
