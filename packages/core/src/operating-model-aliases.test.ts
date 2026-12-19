import { describe, expect, it } from "vitest";
import {
  PRODUCT_LINES,
  canonicalProductLine,
  lifecycleFor,
  regulatorsForProductLine
} from "./operating-model.js";

// The catalogue and the regulatory model grew two vocabularies.
//
// `PRODUCT_LINES` is keyed the way the client's navigation reads (`car_insurance`,
// `travel_insurance`); `products.line` in the seeded catalogue stores the short operational
// form (`motor`, `travel`, `health`). Nothing joined them, so every seeded product resolved
// to NO regulator — and `[]` is indistinguishable from the legitimate "no regulator on
// file" refusal the four lending lines get.
//
// That is the worst shape a gate can fail in: it refuses for the one product the client
// actually sells, and reports compliance while doing it.

describe("product line name resolution", () => {
  it("resolves the catalogue's names the same way as the canonical keys", () => {
    // The defect, pinned: this returned [] before the alias table existed.
    expect(regulatorsForProductLine("motor").map((r) => r.key)).toEqual(
      regulatorsForProductLine("car_insurance").map((r) => r.key)
    );
    expect(regulatorsForProductLine("motor").length).toBeGreaterThan(0);
  });

  it("maps every seeded catalogue line to a real regulator", () => {
    for (const line of ["motor", "health", "travel", "home", "life"]) {
      expect(regulatorsForProductLine(line).length, line).toBeGreaterThan(0);
    }
  });

  it("routes health to the health authority and motor to the central bank, not both to one", () => {
    expect(regulatorsForProductLine("health").map((r) => r.key)).toEqual(["dha"]);
    expect(regulatorsForProductLine("motor").map((r) => r.key)).toEqual(["ae_central_bank"]);
  });

  it("still refuses a line it has never seen, rather than guessing the nearest match", () => {
    // The alias table must not become a fuzzy matcher: "moto" is not motor.
    expect(regulatorsForProductLine("moto")).toEqual([]);
    expect(regulatorsForProductLine("")).toEqual([]);
    expect(lifecycleFor("moto")).toBeNull();
  });

  it("still gives the four lending lines no regulator, which is the legitimate empty answer", () => {
    for (const line of ["personal_loans", "credit_cards", "home_loans", "car_loans"]) {
      expect(regulatorsForProductLine(line), line).toEqual([]);
    }
  });

  it("gives a catalogue name the same lifecycle as its canonical key", () => {
    expect(lifecycleFor("motor")?.key).toBe(lifecycleFor("car_insurance")?.key);
    expect(lifecycleFor("motor")?.artefact).toBe("policy");
    expect(canonicalProductLine("home")).toBe("home_insurance");
  });

  it("keeps canonicalProductLine total over PRODUCT_LINES", () => {
    for (const key of Object.keys(PRODUCT_LINES)) {
      expect(canonicalProductLine(key), key).toBe(key);
    }
  });
});

describe("every one of the client's eleven lines is represented in the book", () => {
  it("resolves a regulator or a legitimate empty answer for all eleven", async () => {
    const { PRODUCT_LINES } = await import("./operating-model.js");
    const lines = Object.keys(PRODUCT_LINES);
    expect(lines.length).toBe(11);
    for (const line of lines) {
      // Each either has a regulator or is one of the four banking lines with none.
      const regulators = regulatorsForProductLine(line);
      const lending = lifecycleFor(line)?.key === "lending_application";
      expect(regulators.length > 0 || lending, line).toBe(true);
    }
  });
});
