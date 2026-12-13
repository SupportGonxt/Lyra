import { describe, expect, it } from "vitest";
import type { Ctx } from "./context.js";
import {
  RECOMMENDED_HOLDOUT_BPS,
  MAX_HOLDOUT_BPS,
  MIN_PER_ARM,
  Z_CRITICAL,
  holdoutBucket,
  holdoutBpsConfigured,
  holdoutSalt,
  incrementalityReadout,
  isHeldOut
} from "./signal-incrementality.js";

const SALT = holdoutSalt("tn_test");

describe("holdoutBucket", () => {
  it("is deterministic and inside 0..9999", () => {
    for (const id of ["cus_a", "cus_b", "cus_01KE953T00DJ", ""]) {
      const bucket = holdoutBucket(id, SALT);
      expect(bucket).toBeGreaterThanOrEqual(0);
      expect(bucket).toBeLessThan(10_000);
      expect(holdoutBucket(id, SALT)).toBe(bucket);
    }
  });

  it("splits the same person differently under a different salt", () => {
    // The salt is the experiment's identity; if changing it did not re-randomise, two studies
    // would share a control group and neither could be read independently.
    const moved = ["cus_1", "cus_2", "cus_3", "cus_4", "cus_5"].filter(
      (id) => holdoutBucket(id, holdoutSalt("tn_a")) !== holdoutBucket(id, holdoutSalt("tn_b"))
    );
    expect(moved.length).toBeGreaterThan(0);
  });

  it("spreads ten thousand people within two points of the configured share", () => {
    // A hash that clumps would hold out a segment (say, everyone onboarded in one week) rather
    // than a random slice, which is the failure mode that makes a study unreadable.
    const ids = Array.from({ length: 10_000 }, (_, i) => `cus_${i}`);
    const held = ids.filter((id) => isHeldOut(id, SALT, RECOMMENDED_HOLDOUT_BPS)).length;
    expect(held / ids.length).toBeGreaterThan(0.08);
    expect(held / ids.length).toBeLessThan(0.12);
  });
});

describe("isHeldOut", () => {
  it("holds nobody out at 0 and everybody out at 10000", () => {
    expect(isHeldOut("cus_a", SALT, 0)).toBe(false);
    expect(isHeldOut("cus_a", SALT, 10_000)).toBe(true);
  });

  it("agrees with the bucket boundary", () => {
    const id = "cus_boundary";
    const bucket = holdoutBucket(id, SALT);
    expect(isHeldOut(id, SALT, bucket)).toBe(false);
    expect(isHeldOut(id, SALT, bucket + 1)).toBe(true);
  });
});

describe("holdoutBpsConfigured", () => {
  it("is off when unset and clamps into the study's bounds", () => {
    // Off, not 10%: a tenant that never asked for a study must not have a tenth of its audience
    // withheld behind its back.
    expect(holdoutBpsConfigured(undefined)).toBe(0);
    expect(holdoutBpsConfigured(Number.NaN)).toBe(0);
    expect(holdoutBpsConfigured(-40)).toBe(0);
    expect(holdoutBpsConfigured(9000)).toBe(MAX_HOLDOUT_BPS);
    expect(holdoutBpsConfigured(1249.6)).toBe(1250);
  });
});

describe("incrementalityReadout", () => {
  const arm = (eligible: number, converted: number) => ({ eligible, converted });

  it("refuses when nobody was eligible", () => {
    const readout = incrementalityReadout(arm(0, 0), arm(0, 0));
    expect(readout.verdict).toBe("no_demand");
    expect(readout.absoluteLiftPct).toBeNull();
    expect(readout.treated.ratePct).toBeNull();
  });

  it("refuses when nothing was withheld", () => {
    const readout = incrementalityReadout(arm(500, 50), arm(0, 0));
    expect(readout.verdict).toBe("no_holdout");
    // A treated rate is still a fact about the treated arm, so it is reported.
    expect(readout.treated.ratePct).toBe(10);
    expect(readout.relativeLiftPct).toBeNull();
  });

  it("reports underpowered with what it still needs, not a verdict", () => {
    const readout = incrementalityReadout(arm(100, 10), arm(100, 8));
    expect(readout.verdict).toBe("underpowered");
    expect(readout.neededPerArm).toBe(MIN_PER_ARM - 100);
    // The observation is still shown: 2 points, with the sample size beside it.
    expect(readout.absoluteLiftPct).toBe(2);
  });

  it("calls a two-point gap at a thousand a side inconclusive", () => {
    const readout = incrementalityReadout(arm(1000, 120), arm(1000, 100));
    expect(readout.verdict).toBe("inconclusive");
    expect(Math.abs(readout.zScore!)).toBeLessThan(Z_CRITICAL);
    expect(readout.absoluteLiftPct).toBe(2);
  });

  it("proves a four-point gap at a thousand a side", () => {
    const readout = incrementalityReadout(arm(1000, 120), arm(1000, 80));
    expect(readout.verdict).toBe("lift_proven");
    expect(readout.zScore).toBeGreaterThan(Z_CRITICAL);
    expect(readout.absoluteLiftPct).toBe(4);
    expect(readout.relativeLiftPct).toBe(50);
  });

  it("calls harm harm", () => {
    const readout = incrementalityReadout(arm(1000, 80), arm(1000, 120));
    expect(readout.verdict).toBe("lift_reversed");
    expect(readout.absoluteLiftPct).toBe(-4);
  });

  it("states no relative lift when the holdout bound nobody", () => {
    // Zero of four hundred is a real observation, and dividing by it would be a fabricated ratio.
    const readout = incrementalityReadout(arm(400, 40), arm(400, 0));
    expect(readout.verdict).toBe("lift_proven");
    expect(readout.relativeLiftPct).toBeNull();
    expect(readout.absoluteLiftPct).toBe(10);
  });
});

// The query, not just the arithmetic: a wrong state string or a window off by one would split
// the study silently, and every verdict above would still pass.
describe("incrementalityFor", () => {
  it("splits the window's demand intention-to-treat and counts a converted request as a bind", async () => {
    const { createClient } = await import("@libsql/client");
    const { drizzle } = await import("drizzle-orm/libsql");
    const { readFileSync, readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { schema } = await import("@lyra/db");
    const { incrementalityFor } = await import("./signal-incrementality.js");

    const migrations = join(import.meta.dirname, "..", "..", "db", "migrations");
    const client = createClient({ url: ":memory:" });
    const statements = readdirSync(migrations)
      .filter((f) => f.endsWith(".sql"))
      .sort()
      .flatMap((f) => readFileSync(join(migrations, f), "utf8").split("--> statement-breakpoint"))
      .map((s) => s.trim())
      .filter(Boolean);
    for (const statement of statements) await client.execute(statement);

    const now = 1_700_000_000_000;
    const ctx = {
      db: drizzle(client),
      tenantId: "t_1",
      actor: { kind: "system", id: "scheduler", tenantId: "t_1", grants: [] },
      requestId: "req_1",
      now,
      locale: "en",
      policy: { autonomyDefault: "suggest", autoApprove: [] } as never,
      entitlements: {} as never
    } as unknown as Ctx;

    // Four hundred in-window requests, half converted, plus two rows the study must ignore: one
    // before the window and one belonging to another tenant.
    const rows = Array.from({ length: 400 }, (_, i) => ({
      id: `qr_${i}`,
      tenantId: "t_1",
      customerId: `cus_${i}`,
      channelId: "ch_1",
      productId: "pr_1",
      inputsJson: "{}",
      currency: "AED",
      state: i % 2 === 0 ? "converted" : "quoting",
      createdAt: now - 1000,
      updatedAt: now - 1000
    }));
    for (let i = 0; i < rows.length; i += 50) {
      await ctx.db.insert(schema.distQuoteRequests).values(rows.slice(i, i + 50) as never);
    }
    await ctx.db.insert(schema.distQuoteRequests).values({
      id: "qr_old",
      tenantId: "t_1",
      customerId: "cus_old",
      channelId: "ch_1",
      productId: "pr_1",
      inputsJson: "{}",
      currency: "AED",
      state: "converted",
      createdAt: now - 10 * 86_400_000,
      updatedAt: now - 10 * 86_400_000
    } as never);
    await ctx.db.insert(schema.distQuoteRequests).values({
      id: "qr_other",
      tenantId: "t_2",
      customerId: "cus_other",
      channelId: "ch_1",
      productId: "pr_1",
      inputsJson: "{}",
      currency: "AED",
      state: "converted",
      createdAt: now - 1000,
      updatedAt: now - 1000
    } as never);

    const readout = await incrementalityFor(ctx, now - 86_400_000, now + 1, 1000);
    expect(readout.treated.eligible + readout.holdout.eligible).toBe(400);
    // The split is the assignment function's, so the totals have to match it exactly.
    const held = Array.from({ length: 400 }, (_, i) => `cus_${i}`).filter((id) =>
      isHeldOut(id, holdoutSalt("t_1"), 1000)
    ).length;
    expect(readout.holdout.eligible).toBe(held);
    expect(readout.holdout.converted).toBe(
      Array.from({ length: 400 }, (_, i) => i).filter((i) => i % 2 === 0 && isHeldOut(`cus_${i}`, holdoutSalt("t_1"), 1000)).length
    );
    // 400 people is 200 short of a verdict on one arm at 10%, so it refuses.
    expect(readout.verdict).toBe("underpowered");
  });
});
