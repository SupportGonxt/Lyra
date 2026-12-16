import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { openapi } from "./openapi.js";

// The document tells an integrator whether to send a request body; the handler decides whether it is
// read at all. Those two disagreed in both directions:
//
//   - `POST /v1/ledger/periods/{code}/reopen` reads a required `reason` and the SDK published no body
//     at all, so a caller following the SDK could not supply it and got a 400 on every attempt.
//   - Six operations published a required JSON body — a body their handler never looked at, and whose
//     schema was the generic `{ type: "object" }` — so the SDK demanded an argument that did nothing.
//
// This reads the router files through the TypeScript parser rather than a regular expression: the
// handler may be inline, passed by name, or call a helper (setAiPaused reads the body for the two AI
// kill-switch routes), and a route's segment runs into the next route's text.

const API_SRC = dirname(fileURLToPath(import.meta.url));
const INDEX = readFileSync(join(API_SRC, "index.ts"), "utf8");

interface Route {
  key: string;
  where: string;
  reads: boolean;
}

const BODY_HELPERS = new Set(["body", "formOf", "csvBody", "scimBody"]);
/** `c.req.text()`, `c.req.json()`, `c.req.parseBody()`, `c.req.formData()`. */
const REQ_READERS = new Set(["json", "text", "parseBody", "formData"]);
const METHODS = new Set(["get", "post", "put", "patch", "delete"]);

const source = (file: string): ts.SourceFile =>
  ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

/** Top-level functions and const-arrow functions, by name: what a handler passed by name can resolve to. */
function locals(sf: ts.SourceFile): Map<string, ts.Node> {
  const found = new Map<string, ts.Node>();
  for (const statement of sf.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) found.set(statement.name.text, statement);
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (
          ts.isIdentifier(declaration.name) &&
          declaration.initializer &&
          (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))
        ) {
          found.set(declaration.name.text, declaration.initializer);
        }
      }
    }
  }
  return found;
}

function readsBody(sf: ts.SourceFile, decls: Map<string, ts.Node>, handler: ts.Node, seen: Set<ts.Node>): boolean {
  let reads = false;
  const visit = (node: ts.Node): void => {
    if (reads) return;
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee)) {
        if (BODY_HELPERS.has(callee.text)) {
          reads = true;
          return;
        }
        const target = decls.get(callee.text);
        if (target && !seen.has(target)) {
          seen.add(target);
          reads = readsBody(sf, decls, target, seen);
          if (reads) return;
        }
      } else if (ts.isPropertyAccessExpression(callee) && REQ_READERS.has(callee.name.text)) {
        const receiver = callee.expression;
        if (ts.isPropertyAccessExpression(receiver) && receiver.name.text === "req") {
          reads = true;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(handler);
  return reads;
}

/** Every `X.<method>("path", handler)` call in a file, with the handler resolved. */
function registered(sf: ts.SourceFile, variable: string, prefix: string, where: string): Route[] {
  const out: Route[] = [];
  const decls = locals(sf);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const call = node.expression;
      if (
        ts.isIdentifier(call.expression) &&
        call.expression.text === variable &&
        METHODS.has(call.name.text) &&
        node.arguments.length >= 2 &&
        ts.isStringLiteral(node.arguments[0]!)
      ) {
        const path = node.arguments[0]!.text;
        const full = path === "" || path === "/" ? prefix : `${prefix.replace(/\/$/, "")}/${path.replace(/^\//, "")}`;
        let handler: ts.Node | undefined = node.arguments[1];
        if (handler && ts.isIdentifier(handler)) handler = decls.get(handler.text);
        if (handler) {
          out.push({
            key: `${call.name.text.toUpperCase()} ${full.replace(/:(\w+)/g, "{$1}")}`,
            where,
            reads: readsBody(sf, decls, handler, new Set([handler]))
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function routes(): Route[] {
  const files = new Map<string, string>();
  for (const m of INDEX.matchAll(/import\s*\{([^}]+)\}\s*from\s*"\.\/([\w./-]+)\.js"/g)) {
    for (const raw of m[1]!.split(",")) {
      const name = raw.trim().split(/\s+as\s+/).pop();
      if (name) files.set(name, join(API_SRC, `${m[2]!}.ts`));
    }
  }
  const out: Route[] = [];
  for (const mount of INDEX.matchAll(/app\.route\(\s*"([^"]+)"\s*,\s*(\w+)/g)) {
    const file = files.get(mount[2]!);
    if (!file) continue;
    out.push(...registered(source(file), mount[2]!, mount[1]!, file.slice(API_SRC.length + 1)));
  }
  // Handlers registered straight on the app in index.ts never pass through a router file.
  out.push(...registered(source(join(API_SRC, "index.ts")), "app", "", "index.ts"));
  return out;
}

/** `METHOD /path` -> whether the served document publishes a request body. */
function documented(): Map<string, boolean> {
  const spec = openapi() as { paths: Record<string, Record<string, { requestBody?: unknown }>> };
  const out = new Map<string, boolean>();
  for (const [path, ops] of Object.entries(spec.paths)) {
    const clean = path.replace(/:(\w+)/g, "{$1}").replace(/\/$/, "");
    for (const [method, op] of Object.entries(ops)) out.set(`${method.toUpperCase()} ${clean}`, Boolean(op.requestBody));
  }
  return out;
}

describe("the request body the contract publishes is the one the handler reads", () => {
  const all = routes();
  const spec = documented();
  const compared = all.filter((r) => spec.has(r.key));

  it("resolved most routes rather than passing on a handful", () => {
    expect(compared.length).toBeGreaterThan(300);
  });

  it("publishes a body wherever the handler reads one", () => {
    const missing = compared
      .filter((r) => r.reads && !spec.get(r.key))
      .map((r) => `${r.key} (${r.where}): the handler reads a body the document does not publish`);
    expect(missing.join("\n")).toBe("");
  });

  it("publishes no body where the handler reads none", () => {
    const phantom = compared
      .filter((r) => !r.reads && spec.get(r.key))
      .map((r) => `${r.key} (${r.where}): the document publishes a body the handler never reads`);
    expect(phantom.join("\n")).toBe("");
  });
});
