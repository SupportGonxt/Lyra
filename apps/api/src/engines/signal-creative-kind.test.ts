import { describe, expect, it } from "vitest";
import { buildPrompt, type CreativeKind } from "./signal-creative.js";

// `kind` was stored and never used, so every channel got the same instruction. The
// simulated panel rejected organic social on authenticity in every run, and the reason was
// structural: the prompt never said what the asset was for.
//
// These tests pin the two properties that matter — a sponsored placement must not read as a
// personal recommendation, and an organic post must not pretend to be one either.

const nouns = { domain: "insurance" } as never;

function promptFor(kind: CreativeKind) {
  return buildPrompt({ brief: "motor cover for UAE drivers", locale: "en", count: 3, nouns, kind });
}

describe("buildPrompt kind guidance", () => {
  it("tells a paid social advert that it is sponsored", () => {
    const p = promptFor("paid_social");
    expect(p.system).toMatch(/SPONSORED social advert/i);
    expect(p.system).toMatch(/call to action/i);
  });

  it("forbids a paid ad from imitating a customer testimonial", () => {
    const p = promptFor("paid_social");
    expect(p.system).toMatch(/testimonial/i);
    expect(p.system).toMatch(/must not mistake it for one/i);
  });

  it("keeps organic social organic, and forbids faking a personal recommendation", () => {
    const p = promptFor("social");
    expect(p.system).toMatch(/ORGANIC social post/i);
    expect(p.system).not.toMatch(/SPONSORED/);
    expect(p.system).toMatch(/personal recommendation/i);
  });

  it("gives each kind a different instruction", () => {
    const kinds: CreativeKind[] = ["ad", "lp", "email", "social", "paid_social", "video_script"];
    const systems = new Set(kinds.map((k) => promptFor(k).system));
    // Six kinds, six distinct prompts — the defect was that all of them were one prompt.
    expect(systems.size).toBe(kinds.length);
  });

  it("still carries the prohibitions every kind shares", () => {
    for (const kind of ["ad", "lp", "email", "social", "paid_social", "video_script"] as CreativeKind[]) {
      const p = promptFor(kind);
      expect(p.system).toMatch(/never claim a guarantee/i);
      expect(p.system).toMatch(/cheapest or best/i);
    }
  });
});
