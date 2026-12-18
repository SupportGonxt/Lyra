import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PERMISSIONS } from "@lyra/core/rbac";
import { WORKSPACES } from "./index";
import { ar } from "../i18n/ar";
import { en } from "../i18n/en";
import { deleteConfirmKey, labelsFor, type ActionSpec, type BulkSpec, type WorkspaceSpec } from "./spec";

// A declared action is a verb on a record screen: it posts to an endpoint the
// API owns, so it has to name a permission the platform actually grants, and
// every word it puts in front of a person — its button, its confirm prompt, its
// fields and their hints — has to exist in both locales. An action whose label
// key is missing renders as `policies.ntu`, which is how a state change ends up
// looking like a typo (docs/ui.md §7 item 15).
//
// The same holds for the bulk bar's actions (BulkSpec): they post to the tab's
// bulk endpoint with a permission of their own — `axis:cases:assign` is not
// `axis:cases:update` — and their labels live in the same catalogues. They
// were the one declared surface this file did not walk (§63.7).

const held = new Set<string>(PERMISSIONS);

const declared: Array<{ spec: WorkspaceSpec; tab: string; action: ActionSpec }> = WORKSPACES.flatMap(
  (spec) =>
    spec.tabs.flatMap((tab) => (tab.actions ?? []).map((action) => ({ spec, tab: tab.key, action })))
);

/** Every key an action shows a person, in the order they meet them. */
function words(action: ActionSpec): string[] {
  return [
    action.labelKey,
    ...(action.confirm ? [`${action.labelKey}.confirm`] : []),
    ...(action.fields ?? []).flatMap((field) => [field.name, ...(field.hintKey ? [field.hintKey] : [])])
  ];
}

describe("declared record actions", () => {
  it("exist at all — the mechanism is wired, not shelved", () => {
    expect(declared.length).toBeGreaterThan(0);
  });

  it.each(declared.map((entry) => [`${entry.spec.path}/${entry.tab}:${entry.action.intent}`, entry] as const))(
    "%s names a real permission and says its words in both locales",
    (_name, { spec, action }) => {
      expect(held.has(action.permission)).toBe(true);
      // `{id}` is what actionUrl substitutes; a path without it would post to
      // the collection and create something instead of changing this record.
      expect(action.path).toContain("{id}");
      for (const locale of ["en", "ar"]) {
        const label = labelsFor(spec, locale);
        // `labelsFor` answers with the key itself when no catalogue holds it.
        for (const key of words(action)) expect([locale, key, label(key)]).not.toEqual([locale, key, key]);
      }
    }
  );
});

const bulks: Array<{ spec: WorkspaceSpec; tab: string; bulk: BulkSpec; action: BulkSpec["actions"][number] }> =
  WORKSPACES.flatMap((spec) =>
    spec.tabs.flatMap((tab) => (tab.bulk?.actions ?? []).map((action) => ({ spec, tab: tab.key, bulk: tab.bulk!, action })))
  );

/** Every key a bulk action shows a person: its button, and its field's word and hint. */
function bulkWords(action: BulkSpec["actions"][number]): string[] {
  return [
    action.labelKey,
    ...(action.field ? [action.field.name, ...(action.field.hintKey ? [action.field.hintKey] : [])] : [])
  ];
}

describe("declared bulk actions", () => {
  it("exist at all — the bulk bar is wired, not shelved", () => {
    expect(bulks.length).toBeGreaterThan(0);
  });

  it.each(bulks.map((entry) => [`${entry.spec.path}/${entry.tab}:${entry.action.value}`, entry] as const))(
    "%s names a real permission and says its words in both locales",
    (_name, { spec, bulk, action }) => {
      expect(held.has(action.permission)).toBe(true);
      // The endpoint itself is held against the contract by
      // spec.endpoints.test.ts; this only keeps it shaped like an API path
      // and keeps the selection key non-empty — an empty idsKey would post
      // the selected rows under no name at all.
      expect(bulk.api).toMatch(/^\/v1\//);
      expect(bulk.idsKey.length).toBeGreaterThan(0);
      for (const locale of ["en", "ar"]) {
        const label = labelsFor(spec, locale);
        for (const key of bulkWords(action)) expect([locale, key, label(key)]).not.toEqual([locale, key, key]);
      }
    }
  );
});

describe("the delete confirm", () => {
  it("promises restore only where the API offers it", () => {
    // record.tsx deletes through DELETE /{id} on every tab that declares
    // remove — but only the soft-delete tabs (spec.ts's `softDelete`, the same
    // flag module.tsx gates the deleted view on) register POST /{id}/restore.
    // On a hard-delete tab the old single message promised "retained for audit
    // and can be restored by an administrator", which was the dead-claims-create
    // lie in user-facing words (§63.3). The choice and both strings are pinned
    // here so the promise cannot outlive the route again.
    expect(deleteConfirmKey({ softDelete: true })).toBe("common.deleteConfirm");
    expect(deleteConfirmKey({ softDelete: false })).toBe("common.deleteConfirmHard");
    expect(deleteConfirmKey({})).toBe("common.deleteConfirmHard");
    for (const catalog of [en, ar]) {
      expect(catalog["common.deleteConfirm"].length).toBeGreaterThan(0);
      expect(catalog["common.deleteConfirmHard"].length).toBeGreaterThan(0);
    }
    expect(en["common.deleteConfirm"].toLowerCase()).toContain("restored");
    expect(en["common.deleteConfirmHard"].toLowerCase()).not.toContain("restore");
    expect(ar["common.deleteConfirm"]).toContain("استعاد");
    expect(ar["common.deleteConfirmHard"]).not.toContain("استعاد");
    // And the wiring: record.tsx must choose through the helper. An
    // unconditional `t("common.deleteConfirm")` would pass every assertion
    // above while lying on all 43 hard-delete tabs again.
    const record = readFileSync(fileURLToPath(new URL("../routes/record.tsx", import.meta.url)), "utf8");
    expect(record).toContain("t(deleteConfirmKey(tab))");
    expect(record).not.toContain('t("common.deleteConfirm")');
  });
});
