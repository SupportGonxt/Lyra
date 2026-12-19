import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// modules/spec.endpoints.test.ts holds the spec-driven tabs to the contract. Most
// of the product is not spec-driven: quote desks, claims, settlement, staff,
// policy detail and the rest build their own calls. Nothing checked that the
// path those screens write is one the API serves or that the verb matches — a
// string is invisible to the typechecker, and api-paths.test.ts only requires
// the `/v1/` prefix. A lost slash, a stale path segment or a copy-pasted verb
// would be a 404 or 405 on a click, with no test watching.
//
// The contract is the committed generated client (OPERATION_META, built from the
// same openapi() the API serves and the SDK ships). The call sites are found by
// scanning source, so the guard selects its own subjects: every literal `/v1/…`
// first argument is checked; a template starting `${…}` is a spec value (those
// are the tabs, guarded by spec.endpoints.test.ts); everything else is a
// variable, a concatenation or a declaration.
//
// A `{param}` segment of the contract matches any literal segment of the same
// shape, and a `${…}` segment of the call matches any contract segment, because
// neither side can know the other's runtime value. The verb is read from the
// options argument: a literal `method` wins; an object literal with neither
// `method` nor a spread defaults to GET (api.server.ts:46); an options variable
// (usually `{ env, request }` defined by the loader) or a spread whose `opts`
// may hold the verb is treated as unknown and only the path is checked.
//
// On the day it landed it found no mismatches: the bespoke calls agree with the
// contract. It is held here so the next hand-written call is checked the day it
// is added.

const APP = fileURLToPath(new URL(".", import.meta.url));

/** The helpers in api.server.ts that take an API path as their first argument. */
const HELPERS = ["api", "apiFetch", "proxyFile"] as const;

const SDK = readFileSync(fileURLToPath(new URL("../../../packages/sdk/src/generated.ts", import.meta.url)), "utf8");

interface Endpoint {
  method: string;
  /** The path split on `/`; `{name}` is a parameter and matches any one segment. */
  segments: string[];
}

const endpoints: Endpoint[] = [];
for (const line of SDK.split("\n")) {
  const m = /^\s*"([A-Z]+) ([^"]+)": \{ tag: "[^"]+", summary: .*$/.exec(line);
  if (!m) continue;
  endpoints.push({ method: m[1]!, segments: m[2]!.split("/") });
}

const isParam = (segment: string) => /^\{[^}]+\}$/.test(segment);
/** A call segment built from `${…}`; its value is not known here. */
const isDynamic = (segment: string) => segment === "{}";

/** A call resolves when a contract operation has the same or a compatible shape. */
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

/**
 * The source text of one argument starting at `start`, up to its top-level `,` or `)`.
 * Quotes and template interpolations are traversed, because a path literal and an
 * options object both contain punctuation that is not a separator.
 */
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

/** The verb the options argument states, or null when the argument cannot say. */
function methodOf(second: string | null): string | null {
  if (second === null) return null;
  const trimmed = second.trim();
  if (!trimmed.startsWith("{")) return null; // an options variable or a parameter
  const literal = /\bmethod:\s*["']([A-Z]+)["']/.exec(trimmed);
  if (literal) return literal[1]!;
  if (/\bmethod\s*:/.test(trimmed)) return null; // `method: someVariable`
  if (trimmed.includes("...")) return null; // the spread may carry the verb
  return "GET"; // api.server.ts:46
}

/** Split a literal path into segments, with `${…}` segments marked dynamic and any query dropped. */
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
    if (c === "?") break; // the query string is not part of the path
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

interface Call {
  helper: string;
  where: string;
  /** The verb when the options argument states one, else null (path-only check). */
  method: string | null;
  path: string;
  segments: string[];
}

function calls(file: string, source: string): Call[] {
  const out: Call[] = [];
  const pattern = new RegExp(`(?<![\\w.$])(${HELPERS.join("|")})\\s*(?=[<(])`, "g");
  for (const match of source.matchAll(pattern)) {
    let i = (match.index ?? 0) + match[0].length;
    if (source.charAt(i) === "<") {
      // Balance the generic argument; `=>` inside a function type is not a close.
      let depth = 0;
      for (; i < source.length; i++) {
        if (source.charAt(i) === "<") depth++;
        else if (source.charAt(i) === ">" && source.charAt(i - 1) !== "=" && --depth === 0) break;
      }
      i++;
    }
    while (/\s/.test(source.charAt(i))) i++;
    if (source.charAt(i) !== "(") continue; // a type or a declaration, not a call
    i++;
    while (/\s/.test(source.charAt(i))) i++;
    const first = readArg(source, i);
    const quote = first.text.charAt(0);
    if (quote !== '"' && quote !== "'" && quote !== "`") continue; // an expression
    if (first.text.charAt(first.text.length - 1) !== quote) continue;
    const body = first.text.slice(1, -1);
    if (!body.startsWith("/v1/")) continue; // a spec head, a non-v1 route or an expression
    const second = source.charAt(first.end) === "," ? readArg(source, skipSpace(source, first.end + 1)).text : null;
    const line = source.slice(0, match.index).split("\n").length;
    out.push({
      helper: match[1] ?? "",
      where: `${file.slice(APP.length).replace(/^\//, "")}:${line}`,
      method: methodOf(second),
      path: body.split("?")[0] ?? body,
      segments: segmentsOf(body)
    });
  }
  return out;
}

describe("the API calls the bespoke screens build", () => {
  const found = sources(APP).flatMap((file) => calls(file, readFileSync(file, "utf8")));

  it("finds the call sites it is meant to guard", () => {
    // One known site per helper, a named screen, and enough calls that a scanner
    // which stopped matching a shape fails here instead of passing by seeing nothing.
    for (const helper of HELPERS) expect(found.some((c) => c.helper === helper), helper).toBe(true);
    expect(found.some((c) => c.where.startsWith("routes/north-brief.tsx"))).toBe(true);
    expect(found.length).toBeGreaterThanOrEqual(450);
    // Most calls state their verb; the rest are options variables or spreads and
    // are checked for the path only, which the test below still does.
    expect(found.filter((c) => c.method !== null).length).toBeGreaterThanOrEqual(300);
  });

  it("calls no endpoint the contract does not publish", () => {
    const misses = found
      .filter((c) => !resolves(c.method, c.segments))
      .map((c) => `${c.where}  ${c.method ?? "?"} ${c.path}`);
    expect(misses).toEqual([]);
  });
});
