import { readFileSync } from "node:fs";
import { dirname, join as joinPath } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { openapi } from "./openapi.js";

// A route the OpenAPI document does not describe is a route the SDK cannot call: `generated.ts` is
// built from that document, so an undocumented endpoint is reachable by curl and invisible to every
// integrator. This is how `POST /v1/axis/claims` — the FNOL write — and SIGNAL's spend write path
// stayed unshipped while their handlers were live.
//
// The check is mechanical on purpose: it parses the router files, so prose cannot drift from code.

const SRC = joinPath(dirname(fileURLToPath(import.meta.url)));
const INDEX = readFileSync(joinPath(SRC, "index.ts"), "utf8");

/** `/v1/realtime` plus `/presence` becomes `/v1/realtime/presence`, `:id` becomes `{id}`. */
function normalise(prefix: string, path: string): string {
  const full = path === "" || path === "/" ? prefix : `${prefix.replace(/\/$/, "")}/${path.replace(/^\//, "")}`;
  return full.replace(/:(\w+)/g, "{$1}");
}

/** Router variable -> file it lives in, resolved through index.ts's own imports. */
function routerFiles(): Map<string, string> {
  const found = new Map<string, string>();
  for (const m of INDEX.matchAll(/import\s*\{([^}]+)\}\s*from\s*"\.\/([\w./-]+)\.js"/g)) {
    for (const raw of m[1]!.split(",")) {
      const name = raw.trim().split(/\s+as\s+/).pop();
      if (name) found.set(name, joinPath(SRC, `${m[2]!}.ts`));
    }
  }
  return found;
}

interface Operation {
  method: string;
  path: string;
  where: string;
}

function declared(): Operation[] {
  const files = routerFiles();
  const out: Operation[] = [];

  // A handler registered straight on the app never passes through a router file.
  for (const m of INDEX.matchAll(/^app\.(get|post|put|patch|delete)\(\s*"([^"]+)"/gm)) {
    out.push({ method: m[1]!.toUpperCase(), path: normalise("", m[2]!), where: "index.ts" });
  }

  for (const m of INDEX.matchAll(/app\.route\(\s*"([^"]+)"\s*,\s*(\w+)/g)) {
    const [prefix, variable] = [m[1]!, m[2]!];
    const file = files.get(variable);
    if (!file) continue;
    const body = readFileSync(file, "utf8");
    for (const r of body.matchAll(new RegExp(String.raw`\b${variable}\.(get|post|put|patch|delete)\(\s*"([^"]*)"`, "g"))) {
      out.push({
        method: r[1]!.toUpperCase(),
        path: normalise(prefix, r[2]!),
        where: file.slice(SRC.length + 1)
      });
    }
  }
  return out;
}

function documented(): Set<string> {
  const spec = openapi() as { paths: Record<string, Record<string, unknown>> };
  const out = new Set<string>();
  for (const [path, ops] of Object.entries(spec.paths)) {
    const clean = path.replace(/:(\w+)/g, "{$1}").replace(/\/$/, "");
    for (const method of Object.keys(ops)) out.add(`${method.toUpperCase()} ${clean}`);
  }
  return out;
}

/**
 * Deliberately outside the integrator contract, each for a stated reason:
 * - `/health` and `/openapi.json` are the deployment's own endpoints;
 * - `/carrier-sandbox` is a foreign carrier simulator (ADR-0072), mounted outside `/v1`, with no
 *   tenant and no session — index.ts says it belongs in no integrator's SDK.
 */
const EXEMPT = [/^GET \/health$/, /^GET \/openapi\.json$/, /^\w+ \/carrier-sandbox/];

describe("every route the API serves is in the document the SDK is built from", () => {
  const ops = declared();
  const spec = documented();

  it("parsed the router files rather than trusting them", () => {
    // If the parser silently stopped matching, the parity assertion below would pass on nothing.
    expect(ops.length).toBeGreaterThan(300);
    expect(new Set(ops.map((o) => o.where)).size).toBeGreaterThan(20);
  });

  it("documents every operation", () => {
    const missing = ops
      .filter((op) => !EXEMPT.some((re) => re.test(`${op.method} ${op.path}`)))
      .filter((op) => !spec.has(`${op.method} ${op.path}`))
      .map((op) => `${op.method} ${op.path}  (${op.where})`);
    expect(missing).toEqual([]);
  });
});
