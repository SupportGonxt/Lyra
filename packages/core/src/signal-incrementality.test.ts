import { describe, expect, it } from "vitest";
import type { schema as dbSchema } from "@lyra/db";
import type { Ctx } from "./context.js";
import {
  RECOMMENDED_HOLDOUT_BPS,
  MAX_HOLDOUT_BPS,
  MIN_PER_ARM,
  SHRINK_K,
  Z_CRITICAL,
  holdoutBucket,
  holdoutBpsConfigured,
  holdoutSalt,
  incrementalityReadout,
  isHeldOut,
  upliftWeight
} from "./signal-incrementality.js";
import type { SegmentReadout } from "./signal-incrementality.js";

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

// ADR-0131 §3.5: the segment readout reads the DURABLE assignment log (drift-free), joins the same
// ITT conversion truth, and feeds the estimator UNTOUCHED. It must (a) refuse a verdict below the
// floor, (b) prove lift above it, (c) never mix arms across a `holdoutBps` change, and (d) fall
// back to the drift-exposed recompute — labelled as such — when the log is empty (pre-deploy).
describe("segmentIncrementalityFor", () => {
  const NOW = 1_700_000_000_000;
  const SINCE = NOW - 86_400_000;
  const UNTIL = NOW + 1;
  const BPS = 1000;

  async function setup() {
    const { createClient } = await import("@libsql/client");
    const { drizzle } = await import("drizzle-orm/libsql");
    const { readFileSync, readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { schema } = await import("@lyra/db");
    const { segmentIncrementalityFor } = await import("./signal-incrementality.js");
    const migrations = join(import.meta.dirname, "..", "..", "db", "migrations");
    const client = createClient({ url: ":memory:" });
    for (const s of readdirSync(migrations)
      .filter((f) => f.endsWith(".sql"))
      .sort()
      .flatMap((f) => readFileSync(join(migrations, f), "utf8").split("--> statement-breakpoint"))
      .map((s) => s.trim())
      .filter(Boolean)) {
      await client.execute(s);
    }
    const ctx = {
      db: drizzle(client),
      tenantId: "t_1",
      actor: { kind: "system", id: "scheduler", tenantId: "t_1", grants: [] },
      requestId: "req_1",
      now: NOW,
      locale: "en",
      policy: { autonomyDefault: "suggest", autoApprove: [] } as never,
      entitlements: {} as never
    } as unknown as Ctx;
    return { ctx, schema, segmentIncrementalityFor };
  }

  /** Seed `count` distinct-customer assignment rows for one arm; the first `converted` get a bind. */
  async function seedArm(
    ctx: Ctx,
    schema: typeof dbSchema,
    o: { arm: "treated" | "holdout"; count: number; converted: number; prefix: string; reason?: string | null; holdoutBps?: number }
  ): Promise<void> {
    const bps = o.holdoutBps ?? BPS;
    const customers = Array.from({ length: o.count }, (_, i) => `${o.prefix}_${i}`);
    const asg = customers.map((customerId, i) => ({
      id: `asg_${o.prefix}_${i}`,
      tenantId: "t_1",
      customerId,
      campaignId: "cmp_1",
      audienceId: "aud_1",
      reason: o.reason ?? null,
      productId: null,
      channelId: null,
      arm: o.arm,
      disposition: o.arm === "holdout" ? "held_out" : "eligible",
      holdoutBps: bps,
      saltVersion: holdoutSalt("t_1"),
      ts: NOW - 1000
    }));
    for (let i = 0; i < asg.length; i += 20) {
      await ctx.db.insert(schema.signalHoldoutAssignments).values(asg.slice(i, i + 20) as never);
    }
    const conv = customers.slice(0, o.converted).map((customerId, i) => ({
      id: `qr_${o.prefix}_${i}`,
      tenantId: "t_1",
      customerId,
      channelId: "ch_1",
      productId: "pr_1",
      inputsJson: "{}",
      currency: "AED",
      state: "converted",
      createdAt: NOW - 1000,
      updatedAt: NOW - 1000
    }));
    for (let i = 0; i < conv.length; i += 20) {
      await ctx.db.insert(schema.distQuoteRequests).values(conv.slice(i, i + 20) as never);
    }
  }

  it("refuses a verdict below the floor, from the log, and says what it would need", async () => {
    const { ctx, schema, segmentIncrementalityFor } = await setup();
    await seedArm(ctx, schema, { arm: "treated", count: 100, converted: 20, prefix: "u_t" });
    await seedArm(ctx, schema, { arm: "holdout", count: 100, converted: 4, prefix: "u_h" });
    const cells = await segmentIncrementalityFor(ctx, SINCE, UNTIL, BPS, "global");
    const g = cells.get("global")!;
    expect(g.source).toBe("log");
    expect(g.verdict).toBe("underpowered");
    expect(g.neededPerArm).toBe(MIN_PER_ARM - 100);
    expect(g.treated.eligible).toBe(100);
    expect(g.treated.converted).toBe(20);
    expect(g.holdout.eligible).toBe(100);
    expect(g.holdout.converted).toBe(4);
  });

  it("proves lift above the floor with a significant treated>holdout difference", async () => {
    const { ctx, schema, segmentIncrementalityFor } = await setup();
    // 250/arm, 20% vs 4% → z ≈ 5.5, well past 1.96.
    await seedArm(ctx, schema, { arm: "treated", count: 250, converted: 50, prefix: "p_t" });
    await seedArm(ctx, schema, { arm: "holdout", count: 250, converted: 10, prefix: "p_h" });
    const cells = await segmentIncrementalityFor(ctx, SINCE, UNTIL, BPS, "global");
    const g = cells.get("global")!;
    expect(g.source).toBe("log");
    expect(g.verdict).toBe("lift_proven");
    expect(g.neededPerArm).toBeNull();
    expect(g.zScore).toBeGreaterThan(Z_CRITICAL);
  });

  it("never mixes arms across a holdoutBps change — a drifted query reads a different study", async () => {
    const { ctx, schema, segmentIncrementalityFor } = await setup();
    await seedArm(ctx, schema, { arm: "treated", count: 300, converted: 60, prefix: "d_t", holdoutBps: 1000 });
    await seedArm(ctx, schema, { arm: "holdout", count: 300, converted: 6, prefix: "d_h", holdoutBps: 1000 });
    // The study as written (bps=1000) reads from the log.
    const atWritten = (await segmentIncrementalityFor(ctx, SINCE, UNTIL, 1000, "global")).get("global")!;
    expect(atWritten.source).toBe("log");
    expect(atWritten.treated.eligible).toBe(300);
    // A query at a bps nobody was assigned under finds no log rows for that study, so it must NOT
    // reuse the bps=1000 arms — it falls back to the drift-exposed recompute and says so.
    const atDrift = (await segmentIncrementalityFor(ctx, SINCE, UNTIL, 2000, "global")).get("global")!;
    expect(atDrift.source).toBe("recomputed");
    expect(atDrift.treated.eligible).not.toBe(300);
  });

  it("falls back to the recompute, labelled, when the log is empty (pre-deploy history)", async () => {
    const { ctx, schema, segmentIncrementalityFor } = await setup();
    // No assignment rows at all; only demand. The recompute splits demand by isHeldOut, exactly as
    // incrementalityFor does, and is labelled drift-exposed.
    const conv = Array.from({ length: 100 }, (_, i) => ({
      id: `qr_${i}`,
      tenantId: "t_1",
      customerId: `cus_${i}`,
      channelId: "ch_1",
      productId: "pr_1",
      inputsJson: "{}",
      currency: "AED",
      state: i % 2 === 0 ? "converted" : "quoting",
      createdAt: NOW - 1000,
      updatedAt: NOW - 1000
    }));
    for (let i = 0; i < conv.length; i += 50) {
      await ctx.db.insert(schema.distQuoteRequests).values(conv.slice(i, i + 50) as never);
    }
    const cells = await segmentIncrementalityFor(ctx, SINCE, UNTIL, BPS, "global");
    const g = cells.get("global")!;
    expect(g.source).toBe("recomputed");
    expect(g.treated.eligible + g.holdout.eligible).toBe(100);
  });

  it("segments the log by prospect reason, one cell per reason, arms kept apart", async () => {
    const { ctx, schema, segmentIncrementalityFor } = await setup();
    await seedArm(ctx, schema, { arm: "treated", count: 120, converted: 24, prefix: "r_t", reason: "quote_expired" });
    await seedArm(ctx, schema, { arm: "holdout", count: 120, converted: 6, prefix: "r_h", reason: "quote_expired" });
    await seedArm(ctx, schema, { arm: "treated", count: 30, converted: 3, prefix: "n_t", reason: "no_policy" });
    const cells = await segmentIncrementalityFor(ctx, SINCE, UNTIL, BPS, "reason");
    expect(cells.has("quote_expired")).toBe(true);
    const qe = cells.get("quote_expired")!;
    expect(qe.source).toBe("log");
    expect(qe.treated.eligible).toBe(120);
    expect(qe.holdout.eligible).toBe(120);
    expect(qe.verdict).toBe("underpowered"); // 120/arm is below the 200 floor
    const np = cells.get("no_policy")!;
    expect(np.treated.eligible).toBe(30);
    expect(np.holdout.eligible).toBe(0); // no holdout seeded for this reason
    expect(np.verdict).toBe("no_holdout");
  });
});

// ADR-0131 MIGRATE M1 (spec §3.6): the rank multiplier read off a segment's own measured lift.
// A pure function of the readout — every honesty edge lives here: only a PROVEN lift moves the
// rank, shrinkage binds at the evidence floor, the clamp caps the blast radius, and nothing ever
// produces a negative weight (a reversed segment is a guardrail alert, not a silent demotion).
describe("upliftWeight (M1 rank multiplier)", () => {
  const readout = (o: {
    verdict: SegmentReadout["verdict"];
    treatedEligible?: number;
    holdoutEligible?: number;
    absoluteLiftPct?: number | null;
  }): SegmentReadout => ({
    verdict: o.verdict,
    treated: { eligible: o.treatedEligible ?? 400, converted: 0, ratePct: null },
    holdout: { eligible: o.holdoutEligible ?? 400, converted: 0, ratePct: null },
    absoluteLiftPct: o.absoluteLiftPct === undefined ? 20 : o.absoluteLiftPct,
    relativeLiftPct: null,
    zScore: null,
    neededPerArm: null,
    scope: "owned_outreach",
    source: "log"
  });

  it("is exactly 1.0 for every verdict that is not lift_proven", () => {
    for (const verdict of ["lift_reversed", "inconclusive", "underpowered", "no_holdout", "no_demand"] as const) {
      expect(upliftWeight(readout({ verdict }))).toBe(1);
    }
  });

  it("never turns lift_reversed into a negative weight (a guardrail alert, not a demotion)", () => {
    expect(upliftWeight(readout({ verdict: "lift_reversed", absoluteLiftPct: -20 }))).toBe(1);
  });

  it("is exactly 1.0 below the evidence floor in either arm", () => {
    expect(upliftWeight(readout({ verdict: "lift_proven", treatedEligible: MIN_PER_ARM - 1 }))).toBe(1);
    expect(upliftWeight(readout({ verdict: "lift_proven", holdoutEligible: MIN_PER_ARM - 1 }))).toBe(1);
  });

  it("is exactly 1.0 when the lift is unknown", () => {
    expect(upliftWeight(readout({ verdict: "lift_proven", absoluteLiftPct: null }))).toBe(1);
  });

  it("shrinks toward the prior: at the floor the measured lift carries half weight", () => {
    expect(SHRINK_K).toBe(MIN_PER_ARM);
    // 1 + 0.4pp × 200/(200 + SHRINK_K) = 1.2 — inside the clamp
    expect(
      upliftWeight(readout({ verdict: "lift_proven", treatedEligible: 200, holdoutEligible: 200, absoluteLiftPct: 0.4 }))
    ).toBeCloseTo(1.2, 10);
  });

  it("shrinks less as evidence accumulates, on the smaller arm", () => {
    // n = min(800, 1200) = 800 → 1 + 0.4 × 800/(800 + 200) = 1.32
    expect(
      upliftWeight(readout({ verdict: "lift_proven", treatedEligible: 800, holdoutEligible: 1200, absoluteLiftPct: 0.4 }))
    ).toBeCloseTo(1.32, 10);
  });

  it("clamps at 2.0: a strong lift saturates rather than owning the cap (blast radius)", () => {
    // 1 + 10pp × 200/400 = 6 → clamped to 2
    expect(
      upliftWeight(readout({ verdict: "lift_proven", treatedEligible: 200, holdoutEligible: 200, absoluteLiftPct: 10 }))
    ).toBe(2);
  });

  it("is exactly 1.0 for a proven lift that rounds to zero points", () => {
    expect(upliftWeight(readout({ verdict: "lift_proven", absoluteLiftPct: 0 }))).toBe(1);
  });
});
