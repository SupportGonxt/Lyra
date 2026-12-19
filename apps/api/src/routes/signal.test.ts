import { describe, expect, it } from "vitest";
import { GenerateBody } from "./signal.js";

// The request schema is the only door into `generateCreatives`, so a kind that
// exists in the engine but not here is unreachable however well it is tested.
// `paid_social` was exactly that: guided to read as an advert and never as a
// customer's own recommendation — the defect the simulated panel kept raising —
// and the schema refused the request.
describe("creative brief schema", () => {
  it("accepts every kind the engine can write, including paid social", () => {
    for (const kind of ["ad", "lp", "email", "social", "paid_social", "video_script"]) {
      expect(GenerateBody.safeParse({ kind, brief: "compare car cover" }).success).toBe(true);
    }
  });

  it("still refuses a kind no writer exists for", () => {
    expect(GenerateBody.safeParse({ kind: "billboard", brief: "x" }).success).toBe(false);
  });
});
