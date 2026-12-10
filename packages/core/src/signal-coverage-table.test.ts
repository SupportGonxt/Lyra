import { describe, expect, it } from "vitest";
import { coverageTable, type CoverageRow } from "./signal-coverage-table.js";

// The coverage table is the structure the simulated panel rewarded (mean 44 vs 36 for
// price ranking), and it is the place a plausible sentence becomes a regulated claim about
// a policy. So the tests are mostly about REFUSING.

const rows: CoverageRow[] = [
  { label: "Own damage", included: true, source: "Motor wording cl. 4.1" },
  { label: "Third-party liability", included: true, source: "Motor wording cl. 3" },
  { label: "Driving outside the UAE", included: false, source: "Territorial limit, cl. 9.2" },
  { label: "Racing and track use", included: false, source: "Exclusions, cl. 11.4" }
];

describe("coverageTable", () => {
  it("renders included and excluded separately", () => {
    const r = coverageTable({ productLine: "car", locale: "en", rows });
    expect(r.ok).toBe(true);
    expect(r.rendered!.included.map((x) => x.label)).toEqual(["Own damage", "Third-party liability"]);
    expect(r.rendered!.excluded.map((x) => x.label)).toEqual(["Driving outside the UAE", "Racing and track use"]);
  });

  it("refuses a row with no source, and names it", () => {
    const r = coverageTable({
      productLine: "car",
      locale: "en",
      rows: [...rows, { label: "Courtesy car", included: true, source: "  " }]
    });
    // All or nothing: rendering the sourced rows and dropping this one would show a policy
    // narrower or wider than the wording, and nobody could tell which row went missing.
    expect(r.ok).toBe(false);
    expect(r.unsourced).toEqual(["Courtesy car"]);
    expect(r.rendered).toBeNull();
  });

  it("refuses an empty table rather than saying nothing is covered", () => {
    const r = coverageTable({ productLine: "car", locale: "en", rows: [] });
    expect(r.ok).toBe(false);
    expect(r.rendered).toBeNull();
  });

  it("always shows the exclusion section, even when nothing is excluded", () => {
    const r = coverageTable({
      productLine: "travel",
      locale: "en",
      rows: [{ label: "Medical", included: true, source: "Travel wording cl. 2" }]
    });
    expect(r.rendered!.text).toContain("What is not covered");
    expect(r.rendered!.text).toContain("Nothing listed");
    // A table that shows only what is covered is a half-truth even when every row is true.
    expect(r.rendered!.excluded).toEqual([]);
  });

  it("writes the Arabic labels natively, not translated headings", () => {
    const r = coverageTable({ productLine: "car", locale: "ar", rows });
    expect(r.rendered!.text).toContain("ما تشمله الوثيقة");
    expect(r.rendered!.text).toContain("ما لا تشمله الوثيقة");
    expect(r.rendered!.text).not.toContain("What is covered");
  });

  it("never states a price or a saving", () => {
    const r = coverageTable({ productLine: "car", locale: "en", rows });
    // The panel's universal objection was the missing price, and compliance forbids
    // inventing one. The winning asset is silent on price on purpose.
    expect(r.rendered!.text).not.toMatch(/AED|د\.إ|%|save|cheap/i);
  });
});
