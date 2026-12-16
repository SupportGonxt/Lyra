import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { WORKSPACES } from "./index";
import type { ResourceSpec, WorkspaceSpec } from "./spec";

// A workspace spec states the endpoint a screen calls and the permission the shell gates the control
// on. The API states the permission the handler checks. Nothing compared the two, so a spec could
// promise a button to an actor the handler would refuse, or call a path the API does not serve —
// the same defect as §61 (permission the handler did not accept) and §62 (body the handler did not
// read), now between the browser and the contract.
//
// The API side is the committed generated client: its OPERATION_META is built from the same openapi()
// the API serves and the SDK ships, so it is the contract an integrator and this UI both read. The
// web side is the specs themselves, imported, so guards run over every declared control.
//
// On the day it landed this found the deleted view on 43 hard-delete tabs (the API answers 400 to
// `?deleted=1` where there is no deletedAt), seven verbs no route serves, and one button gated on a
// permission its handler never checks. `softDelete` is what lets the shell tell a restorable tab
// from one the API would refuse.

const SDK = readFileSync(fileURLToPath(new URL("../../../../packages/sdk/src/generated.ts", import.meta.url)), "utf8");

interface Endpoint {
  method: string;
  /** The path split on `/`; a `{name}` segment is a parameter and matches any one segment. */
  segments: string[];
  permission: string | null;
}

/** Every operation the contract publishes, with the permission it states (or null when it states none). */
const endpoints: Endpoint[] = [];
for (const line of SDK.split("\n")) {
  const m = /^\s*"([A-Z]+) ([^"]+)": \{ tag: "[^"]+", summary: .*$/.exec(line);
  if (!m) continue;
  const perm = /permission: "([^"]+)"/.exec(line);
  endpoints.push({ method: m[1]!, segments: m[2]!.split("/"), permission: perm ? perm[1]! : null });
}

const parameter = /^\{[^}]+\}$/;

function resolve(method: string, path: string): Endpoint | undefined {
  const segments = path.split("/");
  return endpoints.find(
    (e) =>
      e.method === method &&
      e.segments.length === segments.length &&
      e.segments.every((seg, i) => seg === segments[i] || parameter.test(seg))
  );
}

// The contract can state only one permission per operation. Where the handler calls requireAny it
// accepts more, and a control gated on any accepted permission is right. AXIS bulk is the one such
// control this screen has: requireAny([update, assign]) at routes/axis.ts:1966, and the engine maps
// assign → axis:cases:assign (engines/axis-bulk.ts:18). Named here, not silently skipped.
const ALSO_ACCEPTED: Readonly<Record<string, readonly string[]>> = {
  "POST /v1/axis/cases/bulk": ["axis:cases:assign"]
};

interface Call {
  /** Where the control is declared. */
  where: string;
  method: string;
  path: string;
  /** The permission the screen gates the control on. */
  permission: string;
}

function calls(): Call[] {
  const out: Call[] = [];
  for (const spec of WORKSPACES as readonly WorkspaceSpec[]) {
    for (const tab of spec.tabs) {
      const where = `${spec.path} ${tab.key}`;
      out.push({ where: `${where} read`, method: "GET", path: tab.api, permission: tab.read });
      if (tab.create) out.push({ where: `${where} create`, method: "POST", path: tab.api, permission: tab.create });
      if (tab.update)
        out.push({ where: `${where} update`, method: "PATCH", path: `${tab.api}/{id}`, permission: tab.update });
      if (tab.remove) {
        out.push({ where: `${where} remove`, method: "DELETE", path: `${tab.api}/{id}`, permission: tab.remove });
        // The deleted view (and so the restore route) is offered only when the resource soft-deletes.
        if (tab.softDelete)
          out.push({ where: `${where} restore`, method: "POST", path: `${tab.api}/{id}/restore`, permission: tab.remove });
      }
      for (const action of tab.actions ?? [])
        out.push({
          where: `${where} action ${action.intent}`,
          method: "POST",
          path: `${tab.api}${action.path}`,
          permission: action.permission
        });
      for (const action of tab.bulk?.actions ?? [])
        out.push({
          where: `${where} bulk ${action.value}`,
          method: "POST",
          path: tab.bulk!.api,
          permission: action.permission
        });
      if (tab.import)
        out.push({ where: `${where} import`, method: "POST", path: tab.import.api, permission: tab.import.permission });
    }
  }
  return out;
}

const tabs = WORKSPACES.flatMap((spec) => spec.tabs.map((tab) => ({ spec, tab })));
const restoring = (tab: ResourceSpec) => resolve("POST", `${tab.api}/{id}/restore`) !== undefined;

describe("every control's API endpoint exists and gates on the permission the spec names", () => {
  const all = calls();

  it("selected its subjects rather than passing on an empty list", () => {
    expect(all.length).toBeGreaterThan(300);
    expect(WORKSPACES.length).toBeGreaterThan(5);
  });

  it("calls no endpoint the contract does not publish", () => {
    const missing = all
      .filter((c) => !resolve(c.method, c.path))
      .map((c) => `${c.where}: ${c.method} ${c.path} is not in the generated contract`);
    expect(missing.join("\n")).toBe("");
  });

  it("gates each control on the permission the contract states", () => {
    const mismatched = all
      .filter((c) => {
        const stated = resolve(c.method, c.path)?.permission;
        if (stated == null || stated === c.permission) return false;
        return !ALSO_ACCEPTED[`${c.method} ${c.path}`]?.includes(c.permission);
      })
      .map((c) => `${c.where}: screen gates on ${c.permission}, contract states ${resolve(c.method, c.path)?.permission}`);
    expect(mismatched.join("\n")).toBe("");
  });

  it("marks a tab soft-delete exactly when the API registers restore for it", () => {
    const wrong = tabs
      .filter(({ tab }) => tab.remove !== undefined && Boolean(tab.softDelete) !== restoring(tab))
      .map(({ spec, tab }) => `${spec.path} ${tab.key}: softDelete=${Boolean(tab.softDelete)} but restore is ${restoring(tab) ? "registered" : "absent"}`);
    expect(wrong.join("\n")).toBe("");
  });
});
