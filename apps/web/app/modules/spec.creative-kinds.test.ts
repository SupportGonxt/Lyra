import { describe, expect, it } from "vitest";
import { WORKSPACES } from ".";

// The studio's create form is the only way a marketer asks for a creative, and its `kind` list is
// a hand-written literal. `paid_social` was buildable in the engine, guided for exactly the defect
// the simulated panel kept raising ("write it as clearly an advert, never as a customer's own
// recommendation"), accepted by the route — and absent from every list in this file, so the one
// kind the panel asked for was the one nobody could select.
//
// Three copies of the list have to agree: the filter, the create form, and the label map. This is
// the seam where a kind exists and cannot be chosen.

const signal = WORKSPACES.find((w) => w.path === "/signal");
if (!signal) throw new Error("the signal workspace is not declared");

const creatives = signal.tabs.find((r) => r.key === "creatives");
if (!creatives) throw new Error("the signal workspace declares no creatives resource");

/** Every kind the API's request schema accepts (apps/api/src/routes/signal.ts GenerateBody). */
const KINDS = ["ad", "lp", "email", "social", "paid_social", "video_script"];

describe("creative kinds are selectable, filterable and labelled", () => {
  it("offers every kind the request schema accepts", () => {
    const field = creatives.fields?.find((f) => f.name === "kind");
    expect(field?.options).toEqual(expect.arrayContaining(KINDS));
  });

  it("lets the same kinds be filtered, or a created creative vanishes from the list", () => {
    const filter = creatives.filters?.find((f) => f.name === "kind");
    expect(filter?.options).toEqual(expect.arrayContaining(KINDS));
  });

  it("has a word for each kind in both languages", () => {
    // A missing label renders the raw key — `paid_social` shown to an Arabic reader as Latin.
    for (const locale of ["en", "ar"] as const) {
      const labels = signal.labels[locale] as Record<string, string>;
      for (const kind of KINDS) expect(labels[kind], `${locale}:${kind}`).toBeTruthy();
    }
  });
});
