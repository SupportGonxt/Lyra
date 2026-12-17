import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The web twin (apps/web/app/api-contract.test.ts) holds the bespoke screens'
// hand-built calls to the published contract. Mobile builds its own calls too,
// and nothing checked them: a string path is invisible to the typechecker, and
// a stale segment or a copy-pasted verb is a 404/405 on a tap, in an app that
// ships separately from the web bundle.
//
// The seams here are narrower than the web's, which makes them fully enumerable:
// - `request()` in api.ts is the only `fetch` in the app (api.ts:87); every call
//   states its path as a literal or a `/v1/${…}` template, and its verb in the
//   options object or by the `method = "GET"` default (api.ts:69). The only
//   spread any options object carries is `...(signal ? { signal } : {})`, which
//   cannot hold a verb, so after removing it the absence of `method` means GET.
// - the journey screens (app/j/*.tsx) pass literal resource strings to
//   queryRows/listRows/getRow, which build `/v1/{resource}` reads.
// - the generic list and detail screens (app/m/[nav]/) take their resource from
//   RESOURCE_BY_HREF in nav.ts, so every entry of that map must serve both a
//   list read and a record read — the detail screen renders whatever row is
//   tapped, for every entry, with no per-resource exception.
//
// The contract is the same committed generated client the web guard reads
// (OPERATION_META in packages/sdk/src/generated.ts), and the segment rules are
// the same: a `{param}` of the contract matches any literal segment, a `${…}`
// of the call matches any contract segment, and the query string is not part
// of the path.

// `.href` strings, not URL objects: mobile's @types/node vintage types the
// global URL and the url-module URL incompatibly (TS2345 on Symbol.dispose).
const MOBILE = fileURLToPath(new URL("../", import.meta.url).href);
const SRC = `${MOBILE}src`;
const SCREENS = `${MOBILE}app`;

const SDK = readFileSync(fileURLToPath(new URL("../../../packages/sdk/src/generated.ts", import.meta.url).href), "utf8");

interface Endpoint {
  method: string;
  segments: string[];
}

const endpoints: Endpoint[] = [];
for (const line of SDK.split("\n")) {
  const m = /^\s*"([A-Z]+) ([^"]+)": \{ tag: "[^"]+", summary: .*$/.exec(line);
  if (!m) continue;
  endpoints.push({ method: m[1]!, segments: m[2]!.split("/") });
}

const isParam = (segment: string) => /^\{[^}]+\}$/.test(segment);
const isDynamic = (segment: string) => segment === "{}";

function resolves(method: string | null, segments: string[]): boolean {
  return endpoints.some(
    (e) =>
      (method === null || e.method === method) &&
      e.segments.length === segments.length &&
      e.segments.every((seg, i) => isParam(seg) || isDynamic(segments[i]!) || seg === segments[i])
  );
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name) ? [path] : [];
  });
}

/** The source text of one argument starting at `start`, up to its top-level `,` or `)`. */
function readArg(source: string, start: number): { text: string; end: number } {
  let i = start;
  let depth = 0;
  let quote: string | null = null;
  for (; i < source.length; i++) {
    const c = source.charAt(i);
    if (quote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (quote === "`" && c === "$" && source.charAt(i + 1) === "{") {
        // A template interpolation is code, not template text: skip it as a
        // balanced group, including any strings it contains.
        i += 2;
        let nested = 1;
        while (i < source.length && nested > 0) {
          const k = source.charAt(i);
          if (k === '"' || k === "'" || k === "`") {
            const inner = k;
            i++;
            while (i < source.length && source.charAt(i) !== inner) {
              if (source.charAt(i) === "\\") i++;
              i++;
            }
            i++;
            continue;
          }
          if (k === "{") nested++;
          else if (k === "}") nested--;
          i++;
        }
        i--;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      depth++;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) return { text: source.slice(start, i), end: i };
      depth--;
      continue;
    }
    if (c === "," && depth === 0) return { text: source.slice(start, i), end: i };
  }
  return { text: source.slice(start, i), end: i };
}

function skipSpace(source: string, from: number): number {
  let i = from;
  while (/\s/.test(source.charAt(i))) i++;
  return i;
}

/** Split a literal path into segments, `${…}` marked dynamic, query dropped. */
function segmentsOf(body: string): string[] {
  const segments: string[] = [];
  let current = "";
  for (let i = 0; i < body.length; i++) {
    const c = body.charAt(i);
    if (c === "$" && body.charAt(i + 1) === "{") {
      let depth = 1;
      let j = i + 2;
      for (; j < body.length && depth > 0; j++) {
        const k = body.charAt(j);
        if (k === "{") depth++;
        else if (k === "}") depth--;
      }
      current += "{}";
      i = j - 1;
      continue;
    }
    if (c === "?") break;
    if (c === "/") {
      segments.push(current);
      current = "";
      continue;
    }
    current += c;
  }
  segments.push(current);
  return segments.map((seg) => (seg.includes("{}") ? "{}" : seg));
}

/** The verb an options argument states, or null when the argument cannot say. */
function methodOf(second: string | null): string | null {
  if (second === null) return null;
  // The only spread mobile's options objects carry adds `signal` and nothing
  // else; with it removed, no `method` means the api.ts:69 default.
  const trimmed = second.replace(/\.\.\.\(signal \? \{ signal \} : \{\}\)/g, "").trim();
  if (!trimmed.startsWith("{")) return null; // an options variable or a parameter
  const literal = /\bmethod:\s*["']([A-Z]+)["']/.exec(trimmed);
  if (literal) return literal[1]!;
  if (/\bmethod\s*:/.test(trimmed)) return null; // `method: someVariable`
  if (trimmed.includes("...")) return null; // an unrecognised spread may carry the verb
  return "GET"; // api.ts:69
}

interface Call {
  where: string;
  method: string | null;
  path: string;
  segments: string[];
}

/** Every `request()` call whose path is a literal or a `/v1/…` template. */
function requestCalls(file: string, source: string): Call[] {
  const out: Call[] = [];
  for (const match of source.matchAll(/(?<![\w.$])request\s*(?=[<(])/g)) {
    let i = (match.index ?? 0) + match[0].length;
    if (source.charAt(i) === "<") {
      // Balance the generic argument; `<Page<Row>>` nests.
      let depth = 0;
      for (; i < source.length; i++) {
        if (source.charAt(i) === "<") depth++;
        else if (source.charAt(i) === ">" && --depth === 0) break;
      }
      i++;
    }
    i = skipSpace(source, i);
    if (source.charAt(i) !== "(") continue; // the declaration, not a call
    const first = readArg(source, skipSpace(source, i + 1));
    const quote = first.text.charAt(0);
    if (quote !== '"' && quote !== "'" && quote !== "`") continue; // an expression or a parameter
    if (first.text.charAt(first.text.length - 1) !== quote) continue;
    const body = first.text.slice(1, -1);
    if (!body.startsWith("/v1/")) continue;
    const second = source.charAt(first.end) === "," ? readArg(source, skipSpace(source, first.end + 1)).text : null;
    const line = source.slice(0, match.index).split("\n").length;
    out.push({
      where: `${file.slice(MOBILE.length)}:${line}`,
      method: methodOf(second),
      path: body.split("?")[0] ?? body,
      segments: segmentsOf(body)
    });
  }
  return out;
}

interface ResourceCall {
  where: string;
  helper: string;
  resource: string;
}

/** Every listRows/queryRows/getRow call whose resource argument is a literal. */
function resourceCalls(file: string, source: string): ResourceCall[] {
  const out: ResourceCall[] = [];
  for (const match of source.matchAll(/(?<![\w.$])(listRows|queryRows|getRow)\s*\(/g)) {
    const first = readArg(source, skipSpace(source, (match.index ?? 0) + match[0].length));
    if (source.charAt(first.end) !== ",") continue;
    const second = readArg(source, skipSpace(source, first.end + 1));
    const text = second.text.trim();
    const quoted = /^"([^"]+)"$/.exec(text);
    if (!quoted) continue; // the generic screens pass the nav-derived variable
    const line = source.slice(0, match.index).split("\n").length;
    out.push({ where: `${file.slice(MOBILE.length)}:${line}`, helper: match[1] ?? "", resource: quoted[1]! });
  }
  return out;
}

const found = [...sources(SRC), ...sources(SCREENS)].flatMap((file) => {
  const source = readFileSync(file, "utf8");
  return requestCalls(file, source);
});
const resources = [...sources(SRC), ...sources(SCREENS)].flatMap((file) => {
  const source = readFileSync(file, "utf8");
  return resourceCalls(file, source);
});

const nav = readFileSync(`${SRC}/nav.ts`, "utf8");
const map = /const RESOURCE_BY_HREF[^=]*=\s*\{([\s\S]*?)\n\};/.exec(nav);
const navEntries = [...(map?.[1] ?? "").matchAll(/"([^"]+)":\s*"([^"]+)"/g)].map((m) => ({
  href: m[1]!,
  resource: m[2]!
}));

describe("the API calls mobile builds by hand", () => {
  it("finds the call sites it is meant to guard", () => {
    // Enough of each population that a scanner which stopped matching a shape
    // fails here instead of passing by seeing nothing.
    expect(endpoints.length).toBeGreaterThanOrEqual(250);
    expect(found.length).toBeGreaterThanOrEqual(15);
    expect(found.filter((c) => c.method !== null).length).toBeGreaterThanOrEqual(15);
    expect(found.some((c) => c.where.startsWith("src/names.ts"))).toBe(true);
    expect(resources.length).toBeGreaterThanOrEqual(12);
    expect(resources.some((r) => r.resource === "scout/panel-bench"), "the hyphenated route, not the table name").toBe(true);
    expect(navEntries.length).toBeGreaterThanOrEqual(17);
    expect(navEntries.some((e) => e.href === "/ledger-recon" && e.resource === "ledger/recon-runs")).toBe(true);
  });

  it("calls no endpoint the contract does not publish", () => {
    const misses = found
      .filter((c) => !resolves(c.method, c.segments))
      .map((c) => `${c.where}  ${c.method ?? "?"} ${c.path}`);
    expect(misses).toEqual([]);
  });

  it("reads only resources the contract serves", () => {
    const misses = resources
      .filter((r) => {
        const segments = ["", "v1", ...r.resource.split("/")];
        // getRow reads one record; the other two read the collection.
        return r.helper === "getRow"
          ? !resolves("GET", [...segments, "{}"])
          : !resolves("GET", segments);
      })
      .map((r) => `${r.where}  ${r.helper} "${r.resource}"`);
    expect(misses).toEqual([]);
  });

  it("backs every generic screen with a list read and a record read", () => {
    // app/m/[nav]/index.tsx lists RESOURCE_BY_HREF's resource and
    // app/m/[nav]/[id].tsx opens any row of it — both for every entry.
    const misses = navEntries
      .filter((e) => {
        const segments = ["", "v1", ...e.resource.split("/")];
        return !resolves("GET", segments) || !resolves("GET", [...segments, "{}"]);
      })
      .map((e) => `"${e.href}" → ${e.resource}: list ${resolves("GET", ["", "v1", ...e.resource.split("/")]) ? "ok" : "MISSING"}, record ${resolves("GET", ["", "v1", ...e.resource.split("/"), "{}"]) ? "ok" : "MISSING"}`);
    expect(misses).toEqual([]);
  });
});
