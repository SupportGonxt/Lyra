import { describe, expect, it } from "vitest";
import { extractNumbers, materialFigures, normalizeDigits, verifyGroundedClaims, verifyGroundedness, requireGrounded, verifyMaterialClaims } from "./narrator-verify.js";

describe("verifyGroundedness", () => {
  it("passes text whose numbers all trace back to the context", () => {
    const result = verifyGroundedness(
      "The claim is valued at 5000 AED and was opened on 2026-01-05.",
      ["Case CAS-1: kind claim, status review, priority high, opened 2026-01-05, value 5000 AED."]
    );
    expect(result).toEqual({ ok: true, mismatches: [] });
  });

  it("flags a number the context never gave it", () => {
    const result = verifyGroundedness(
      "The claim is valued at 99999 AED.",
      ["Case CAS-1: kind claim, status review, priority high, opened 2026-01-05, value 5000 AED."]
    );
    expect(result.ok).toBe(false);
    expect(result.mismatches).toEqual([99999]);
  });

  it("passes text with no numeric claims at all", () => {
    const result = verifyGroundedness("This case looks routine.", ["Case CAS-1: kind claim, status review."]);
    expect(result).toEqual({ ok: true, mismatches: [] });
  });
});

// docs/27 F46. The failure this pins is not "Arabic scores worse" — it is that
// an unreadable sentence scored *clean*. Before normalisation an Arabic-Indic
// briefing yielded zero numbers, so `mismatches` was empty and every verifier
// built on `extractNumbers` reported ok for any fabrication in it. A golden per
// separator, because an ICU or hand-written renderer emits each of them.
describe("numbers written in Arabic", () => {
  it.each([
    ["Arabic-Indic digits", "١٢٣٤٥", 12345],
    ["Extended Arabic-Indic digits", "۱۲۳۴۵", 12345],
    ["the Arabic decimal separator", "٨٧٫٥", 87.5],
    ["the Arabic thousands separator", "١٢٬٣٤٥", 12345]
  ])("reads %s", (_name, written, expected) => {
    expect(extractNumbers(written)).toEqual([expected]);
  });

  it("does not let a bidi mark split one number into two", () => {
    // Intl interleaves U+200F with Arabic currency output; left in, "١٢٣٤٥"
    // arrives as two numbers that each match nothing in the snapshot.
    expect(extractNumbers("‏١٢٣‏٤٥ درهم")).toEqual([12345]);
  });

  it("reads a sentence that mixes both scripts, as a translated briefing does", () => {
    expect(extractNumbers("بلغ 12345 درهمًا على ١٥٢٣ وثيقة")).toEqual([12345, 1523]);
  });

  it("leaves Latin digits and ordinary punctuation exactly as they were", () => {
    expect(normalizeDigits("1,234.50 on 2026-01-05")).toBe("1,234.50 on 2026-01-05");
  });

  // docs/27 F42 and F46 are one finding seen from two ends: the renderer and
  // the verifier have to agree about what a digit is. This is the join — the
  // exact string `Intl` puts on an ar-SA screen, handed to the function the
  // briefing gate runs on. The UI half is pinned in packages/ui/src/ui.test.ts.
  it("reads back exactly what an ar-SA screen renders", () => {
    expect(extractNumbers(new Intl.NumberFormat("ar-SA").format(1523))).toEqual([1523]);
    expect(
      extractNumbers(new Intl.NumberFormat("ar-SA", { style: "currency", currency: "AED" }).format(1234.5))
    ).toEqual([1234.5]);
  });

  it("catches a fabrication stated in Arabic digits", () => {
    const context = ["Case CAS-1: value 5000 AED."];
    expect(verifyGroundedness("قيمة هذه القضية ٥٠٠٠ درهم.", context).ok).toBe(true);
    expect(verifyGroundedness("قيمة هذه القضية ٨٢٠٠ درهم.", context)).toEqual({
      ok: false,
      mismatches: [8200]
    });
  });
});

// ADR-0118. A grounded answer's numbers are checked against the facts the engine
// assembled, not the snapshot — the fact with a source is the evidence.
describe("verifyGroundedClaims", () => {
  const complete = {
    state: "complete" as const,
    ood: false,
    facts: [
      { value: 26_057_181_587, source: "VBRK.NETWR" },
      { value: 28.4, source: "concentration" }
    ]
  };

  it("passes when every number in the prose is an assembled fact", () => {
    const r = verifyGroundedClaims("Total revenue is 26,057,181,587 and concentration is 28.4%.", complete);
    expect(r).toEqual({ ok: true, mismatches: [] });
  });

  it("flags a number the fact graph never assembled", () => {
    const r = verifyGroundedClaims("Total revenue is 99,999,999.", complete);
    expect(r.ok).toBe(false);
    expect(r.mismatches).toEqual([99999999]);
  });

  it("fails closed when the engine refused to guess", () => {
    const r = verifyGroundedClaims("Revenue is 5,000.", { state: "insufficient", ood: true, facts: [] });
    expect(r.ok).toBe(false);
    expect(r.mismatches).toEqual([5000]);
  });

  it("treats a string fact value as a number where it parses", () => {
    const r = verifyGroundedClaims("Revenue is 1,200.", {
      state: "complete",
      ood: false,
      facts: [{ value: "1200", source: "GL" }]
    });
    expect(r.ok).toBe(true);
  });
});

/* ------------------------------------------- requireGrounded (Aletheia integration) */
//
// Aletheia is wired into 3 of 18 AI engines. Adding the other fifteen is only safe if
// wiring one WITHOUT its evidence fails loudly, because verifyGroundedness(text, []) has
// no numbers to compare against: it passes any prose and rejects any figure, which reads
// as "verified" on exactly the outputs most likely to be fabricated.
describe("requireGrounded", () => {
  const evidence = ["premium: 1250", "excess: 250"];

  it("refuses to pass when there is no evidence at all", () => {
    // The bug this wrapper exists for. Digitless prose with no evidence must NOT be ok.
    const v = requireGrounded("Your cover is ready to review.", [], "refuse");
    expect(v.ok).toBe(false);
    expect(v.reason).toBe("no_evidence");
    expect(v.action).toBe("refuse");
  });

  it("treats whitespace-only evidence the same as none", () => {
    expect(requireGrounded("Prose.", ["", "  "], "flag").reason).toBe("no_evidence");
  });

  it("accepts a figure the evidence contains", () => {
    const v = requireGrounded("Your premium is 1250 with a 250 excess.", evidence, "refuse");
    expect(v.ok).toBe(true);
    expect(v.reason).toBeNull();
    expect(v.action).toBe("accept");
  });

  it("flags a figure the evidence does not contain", () => {
    const v = requireGrounded("Your premium is 900.", evidence, "refuse");
    expect(v.ok).toBe(false);
    expect(v.reason).toBe("ungrounded");
    expect(v.mismatches).toContain(900);
    expect(v.action).toBe("refuse");
  });

  it("carries the caller's policy through, so advisory surfaces can flag not refuse", () => {
    expect(requireGrounded("A premium of 900.", evidence, "flag").action).toBe("flag");
  });
});

describe("materialFigures", () => {
  it("takes percentages, currency amounts and thousands-scale figures", () => {
    expect(materialFigures("save 40% today")).toEqual(["40%"]);
    expect(materialFigures("from AED 1,200")).toEqual(["1200"]);
    expect(materialFigures("cover from 12500")).toEqual(["12500"]);
    expect(materialFigures("0.5% interest")).toEqual(["0.5%"]);
  });

  it("ignores counts and list numbering, which are not claims", () => {
    // A blanket numeric gate blocks this copy, which is how a gate earns a reputation for
    // crying wolf and gets routed around.
    expect(materialFigures("3 easy steps to cover")).toEqual([]);
    expect(materialFigures("variant 1: cover that fits your car")).toEqual([]);
    expect(materialFigures("within 14 days")).toEqual([]);
  });
});

describe("materialFigures — equivalence corpus (pinned across the linear restructure)", () => {
  // Written against the pre-restructure regex and required to stay green across it: the
  // restructure (CodeQL js/polynomial-redos, high) changes how the pattern is evaluated,
  // not what a figure is. These are invariance pins, not RED-first tests.

  it("pins every real figure shape", () => {
    expect(materialFigures("save 40% today")).toEqual(["40%"]);
    expect(materialFigures("0% interest")).toEqual(["0%"]);
    expect(materialFigures("50 % off")).toEqual(["50%"]);
    expect(materialFigures("from AED 1,200")).toEqual(["1200"]);
    expect(materialFigures("aed 5 per day")).toEqual(["5"]);
    expect(materialFigures("only $999")).toEqual(["999"]);
    expect(materialFigures("£1,234.56 monthly")).toEqual(["1234.56"]);
    expect(materialFigures("1,200.50 per year")).toEqual(["1200.50"]);
    expect(materialFigures("1234.")).toEqual(["1234"]);
    expect(materialFigures("70%and 90 %")).toEqual(["70%", "90%"]);
    expect(materialFigures("5%AED 3")).toEqual(["5%", "3"]);
    expect(materialFigures("123,456,789 policies")).toEqual(["123456789"]);
  });

  it("pins every honest negative", () => {
    expect(materialFigures("12.50")).toEqual([]);
    expect(materialFigures("1,2")).toEqual([]);
    expect(materialFigures("AED")).toEqual([]);
    expect(materialFigures("3 easy steps to cover")).toEqual([]);
    expect(materialFigures("within 14 days")).toEqual([]);
  });

  it("reads a European-style token whole instead of gluing digits across the decimal", () => {
    // The one disclosed behaviour difference: the old pattern could restart mid-token and
    // leaked "23456" out of "1.234,56" — a fragment equal to neither reading of the figure.
    // The restructured pass reads the token whole and judges it not-a-figure. No caller
    // produces this format (copy is en/ar with "1,234.56" grouping).
    expect(materialFigures("1.234,56")).toEqual([]);
  });

  it("does not go quadratic on adversarial copy (CodeQL js/polynomial-redos)", () => {
    const started = Date.now();
    expect(materialFigures("0".repeat(200_000)).length).toBe(1);
    expect(materialFigures("0,".repeat(100_000)).length).toBe(1);
    expect(materialFigures("AED" + " ".repeat(100_000))).toEqual([]);
    const long = "9".repeat(50_000);
    expect(materialFigures(`${long}.5% now`)).toEqual([`${long}.5%`]);
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

describe("verifyMaterialClaims", () => {
  it("passes a claim the evidence supplied, in either notation", () => {
    expect(verifyMaterialClaims("save 40% today", ["Motor promo: 40% off"]).ok).toBe(true);
    expect(verifyMaterialClaims("from AED 1200", ["quoted at AED 1,200"]).ok).toBe(true);
  });

  it("catches a percentage the brief never gave", () => {
    const v = verifyMaterialClaims("save 40% on your policy", ["Motor insurance promo"]);
    expect(v.ok).toBe(false);
    expect(v.mismatches).toEqual(["40%"]);
  });

  it("catches an invented price", () => {
    const v = verifyMaterialClaims("cover from AED 899", ["Motor insurance, price shown at quote"]);
    expect(v.ok).toBe(false);
    expect(v.mismatches).toEqual(["899"]);
  });

  it("fails with nothing to check against, rather than passing", () => {
    // The same rule as `requireGrounded`: a verifier with no evidence has verified nothing.
    expect(verifyMaterialClaims("save 40%", []).ok).toBe(false);
    expect(verifyMaterialClaims("save 40%", ["   "]).ok).toBe(false);
  });

  it("passes prose carrying no claim at all", () => {
    expect(verifyMaterialClaims("cover that fits your car, quote in minutes", ["Motor promo"]).ok).toBe(true);
  });
});
