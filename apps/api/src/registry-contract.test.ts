import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getTableColumns } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { Resource } from "./crud.js";
import { HAND_WRITTEN } from "./openapi.js";
import { BY_MODULE } from "./resources.js";

// Two writers, one document, one router. openapi.ts emits a generic entry per
// registry verb and then lets HAND_WRITTEN overwrite it (put()); index.ts
// mounts the custom routers before mountAll, so the same overwrite happens on
// the wire. A registry verb that shares its method+path with a hand-written
// route is therefore dead twice over — the route never runs and the contract
// never shows its gate — yet the declaration keeps advertising a permission
// nothing enforces there. That is exactly how the claims resource came to
// declare `axis:claims:create` while POST /v1/axis/claims has always required
// `axis:claims:register` (the FNOL router): the dead declaration was copied
// into a screen gate and hid the create form from the actor who could use it
// (docs/registers/MODULE-AUDIT.md §63.3).
//
// The other direction fails quietly: packages/sdk/src/generated.ts is
// committed, so a registry edit without regeneration leaves every integrator's
// SDK documenting yesterday's permissions. Hence the second half — for every
// live registry verb, the committed contract must carry the registry's own
// permission string.

const GENERATED = fileURLToPath(new URL("../../../packages/sdk/src/generated.ts", import.meta.url));

/** `{id}`, `{bundleId}` … all become `{}`: one placeholder, any name. */
const norm = (path: string): string => path.replace(/\{[^}]+\}/g, "{}");

interface Verb {
  what: string;
  method: "get" | "post" | "patch" | "delete";
  path: string;
  permission: string;
}

/** The verbs openapi.ts emits for one resource, under the same conditions. */
function verbsOf(module: string, res: Resource): Verb[] {
  const at = `${module}/${res.path}`;
  const base = `/v1/${module}/${res.path}`;
  const item = `${base}/{}`;
  const out: Verb[] = [
    { what: `${at} list read`, method: "get", path: base, permission: res.perms.read },
    { what: `${at} record read`, method: "get", path: item, permission: res.perms.read }
  ];
  if (res.perms.create) out.push({ what: `${at} create`, method: "post", path: base, permission: res.perms.create });
  if (res.perms.update && !res.immutable) {
    out.push({ what: `${at} update`, method: "patch", path: item, permission: res.perms.update });
  }
  if (res.perms.remove && !res.immutable) {
    out.push({ what: `${at} remove`, method: "delete", path: item, permission: res.perms.remove });
    // Same condition the emitter and crud.ts use: restore exists only where
    // the table soft-deletes.
    if ("deletedAt" in getTableColumns(res.table)) {
      out.push({ what: `${at} restore`, method: "post", path: `${item}/restore`, permission: res.perms.remove });
    }
  }
  return out;
}

const ALL_VERBS: Verb[] = Object.entries(BY_MODULE).flatMap(([module, resources]) =>
  resources.flatMap((res) => verbsOf(module, res))
);

// OPERATION_META lines only — the `Endpoints` interface above them shares the
// key shape but not the `{ tag: … }` body (same parse as the web and mobile
// api-contract guards).
const ENDPOINT_LINE = /^\s*"([A-Z]+) ([^"]+)": \{ tag: "[^"]+", summary: .*$/;

function contract(): Map<string, string | undefined> {
  const entries = new Map<string, string | undefined>();
  for (const line of readFileSync(GENERATED, "utf8").split("\n")) {
    const m = ENDPOINT_LINE.exec(line);
    if (!m) continue;
    entries.set(`${m[1]} ${norm(m[2]!)}`, /permission: "([^"]+)"/.exec(line)?.[1]);
  }
  return entries;
}

const WRITTEN_PATHS = new Set(HAND_WRITTEN.map((op) => `${op.method.toUpperCase()} ${norm(op.path)}`));

// Registry verbs that sit under a hand-written path, verified one by one
// against the router that actually serves them: the generic route is mounted
// but unreachable (custom routers mount first, index.ts:130-145 names this
// design), the contract carries the hand-written entry, and — checked by the
// third test below — its permission equals the registry's own, so the dead
// declaration lies about nothing. Each entry cites its live handler.
//
// The comparison below runs in BOTH directions: a new shadowed verb fails
// until it is reviewed and listed, and a listed verb whose hand-written route
// is ever removed (resurrecting the generic one, silently) fails as stale.
// What this list must never contain is a claims-style entry — a shadowed verb
// whose declared permission differs from the route's. Those fail the third
// test no matter what any list says.
const SHADOWED_BUT_CONSISTENT: string[] = [
  "DELETE /v1/analytics/reports/{}", // routes/analytics.ts:221
  "DELETE /v1/analytics/saved-views/{}", // routes/analytics.ts:795
  "DELETE /v1/analytics/schedules/{}", // routes/analytics.ts:595
  "GET /v1/analytics/dashboards", // routes/analytics.ts:664
  "GET /v1/analytics/exports", // routes/analytics.ts:374
  "GET /v1/analytics/reports", // routes/analytics.ts:137
  "GET /v1/analytics/reports/{}", // routes/analytics.ts:191
  "GET /v1/analytics/saved-views", // routes/analytics.ts:754
  "GET /v1/analytics/schedules", // routes/analytics.ts:519
  "GET /v1/analytics/unit-economics", // routes/analytics.ts:807
  "PATCH /v1/analytics/reports/{}", // routes/analytics.ts:197
  "PATCH /v1/signal/spend/{}", // routes/signal.ts:809 (updateSpend)
  "POST /v1/analytics/dashboards", // routes/analytics.ts:676
  "POST /v1/analytics/exports", // routes/analytics.ts:298
  "POST /v1/analytics/reports", // routes/analytics.ts:161 (permission derived from the dataset)
  "POST /v1/analytics/saved-views", // routes/analytics.ts:774
  "POST /v1/analytics/schedules", // routes/analytics.ts:531
  "POST /v1/core/webhooks", // routes/core.ts:178
  "POST /v1/north/boardpacks", // routes/north.ts:189 (assembles; refuses client-supplied sectionsJson)
  "POST /v1/signal/spend" // routes/signal.ts:751 (idempotent per campaign/channel/day)
].sort();

function claimsResource(): Resource {
  const claims = (BY_MODULE.axis ?? []).find((res) => res.path === "claims");
  if (!claims) throw new Error("registry lost the axis/claims resource — this guard's pin needs it");
  return claims;
}

describe("the registry and the committed contract", () => {
  it("has the populations this guard claims to walk", () => {
    expect(Object.keys(BY_MODULE).length).toBeGreaterThanOrEqual(8);
    expect(ALL_VERBS.length).toBeGreaterThan(400);
    expect(HAND_WRITTEN.length).toBeGreaterThan(100);
    expect(contract().size).toBeGreaterThanOrEqual(250);
    // The route the claims fix must not disturb: the FNOL POST survives with
    // its own gate, owned by the hand-written list, not the registry.
    expect(WRITTEN_PATHS.has("POST /v1/axis/claims")).toBe(true);
    expect(contract().get("POST /v1/axis/claims")).toBe("axis:claims:register");
    // The §63.3 regression pin: the claims declaration stays create-less. The
    // permission string lives on in core/jobs.ts's claimsNew audience and in
    // rbac grants; only the dead API declaration was removed.
    expect(claimsResource().perms.create).toBeUndefined();
  });

  it("shadows no registry verb except the reviewed, consistent ones", () => {
    const shadowed = ALL_VERBS.filter((v) => WRITTEN_PATHS.has(`${v.method.toUpperCase()} ${v.path}`)).map(
      (v) => `${v.method.toUpperCase()} ${v.path}`
    ).sort();
    // Both directions: unreviewed new shadows and stale allowlist entries
    // both show up in this diff.
    expect(shadowed).toEqual(SHADOWED_BUT_CONSISTENT);
  });

  it("publishes every live verb with the registry's own permission", () => {
    const doc = contract();
    const wrong = ALL_VERBS.flatMap((v) => {
      const key = `${v.method.toUpperCase()} ${v.path}`;
      if (!doc.has(key)) return [`${v.what}: ${key} is missing from the committed contract — regenerate packages/sdk`];
      const stated = doc.get(key);
      if (stated !== v.permission) {
        return [`${v.what}: registry declares ${v.permission}, contract states ${stated ?? "no permission"}`];
      }
      return [];
    });
    expect(wrong).toEqual([]);
  });
});
