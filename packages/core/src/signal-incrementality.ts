import type { Ctx } from "./context.js";
import { and, eq, gte, lt } from "drizzle-orm";
import { schema } from "@lyra/db";

// **Incrementality, not attribution.** Every comparison platform can tell a carrier how many
// policies it "generated"; the carrier's objection is always the same — those people were going
// to buy anyway. Last-click attribution cannot answer it, and a broker that answers it badly
// loses the argument in every renewal negotiation.
//
// The only answer is a control group: hold a share of the demand pool out of marketing, then
// compare. That is what makes "pay us per incremental bind" a contract a carrier can sign, and
// it is the one thing a lead-gen business structurally cannot offer — its economics need every
// lead sold.
//
// Two rules keep the study honest:
//
// 1. **Assignment is deterministic, not recorded.** A person is held out iff their bucket falls
//    under the fraction, where the bucket is a hash of tenant salt and customer id. No table to
//    drift out of sync with the sender, no double-assignment after a redeploy, and the readout
//    and the exclusion necessarily agree because they are the same function.
// 2. **A verdict is stated only when the sample supports one.** `MIN_PER_ARM` is a disclosure
//    floor, not a model parameter — below it the two-proportion test is not trustworthy, so the
//    readout says `underpowered` and reports what it would need. It never reports a lift the
//    evidence cannot carry, in either direction.

/**
 * The share to use when a tenant switches the study on, in basis points. 10% — enough to measure,
 * small enough to sell.
 *
 * The study is **off unless configured**: a platform that silently withholds a tenth of every
 * audience has changed the tenant's marketing without being asked, and the sender would have no
 * way to tell a holdout from a delivery bug.
 */
export const RECOMMENDED_HOLDOUT_BPS = 1000;

/**
 * A majority-control study measures the absence of the product, not its effect. Half is the
 * ceiling: beyond it the tenant is paying to not do marketing.
 */
export const MAX_HOLDOUT_BPS = 5000;

/**
 * Eligible people per arm before a verdict is stated. A disclosure floor: at ~10% conversion a
 * two-proportion test at this size resolves roughly a two-point difference, which is the
 * smallest gap worth acting on commercially.
 */
export const MIN_PER_ARM = 200;

/** Two-sided 95%. Stated rather than configurable, so a verdict means one thing. */
export const Z_CRITICAL = 1.96;

/**
 * The assignment salt. One string, one meaning: changing it re-randomises every customer, so it
 * carries a version suffix. Scoped by tenant so two tenants' splits are not comparable.
 */
export function holdoutSalt(tenantId: string): string {
  return `${tenantId}:signal-holdout:v1`;
}

/**
 * FNV-1a with a final avalanche, so consecutive customer ids do not land in adjacent buckets.
 * Deterministic across processes and deploys — the property the whole study rests on.
 */
function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return h >>> 0;
}

/** A person's fixed bucket, 0..9999. Same person and salt, same bucket, forever. */
export function holdoutBucket(customerId: string, salt: string): number {
  return hash32(`${salt}:${customerId}`) % 10_000;
}

/**
 * Whether this person is withheld from marketing.
 *
 * `holdoutBps <= 0` holds nobody out and `>= 10_000` holds everybody out, so a tenant that turns
 * the study off gets exactly no exclusions rather than an off-by-one surprise.
 */
export function isHeldOut(customerId: string, salt: string, holdoutBps: number): boolean {
  if (holdoutBps <= 0) return false;
  if (holdoutBps >= 10_000) return true;
  return holdoutBucket(customerId, salt) < holdoutBps;
}

/**
 * Clamp a tenant's configured fraction into the study's bounds.
 *
 * Raising above the ceiling is refused by clamping rather than by throwing: a policy value is
 * configuration, and a configuration that would invalidate the study falls back to the bound
 * with the bound visible in the readout, rather than 500ing the sender.
 */
export function holdoutBpsConfigured(configured: number | undefined): number {
  if (configured === undefined || !Number.isFinite(configured)) return 0;
  return Math.max(0, Math.min(MAX_HOLDOUT_BPS, Math.round(configured)));
}

export interface IncrementalityArm {
  /** People eligible for marketing in the window — the intention-to-treat denominator. */
  readonly eligible: number;
  /** How many of them bound. */
  readonly converted: number;
}

/** Observed rates. Always reported: a rate with its denominator is a description, not a claim. */
export interface IncrementalityObservation {
  readonly eligible: number;
  readonly converted: number;
  /** Percent, rounded to one decimal. Null with no eligible people — 0/0 is not 0%. */
  readonly ratePct: number | null;
}

export type IncrementalityVerdict =
  | "lift_proven"
  | "lift_reversed"
  | "inconclusive"
  | "underpowered"
  | "no_holdout"
  | "no_demand";

export interface IncrementalityReadout {
  /**
   * `lift_proven`: treated converted significantly better at 95%.
   * `lift_reversed`: significantly worse — a real finding, and one to act on.
   * `inconclusive`: enough sample, no difference the evidence supports.
   * `underpowered`: no verdict; `neededPerArm` says what it would take.
   * `no_holdout`: nothing withheld, so there is no comparison to make.
   * `no_demand`: no eligible people at all.
   */
  readonly verdict: IncrementalityVerdict;
  readonly treated: IncrementalityObservation;
  readonly holdout: IncrementalityObservation;
  /** Treated rate minus holdout rate, percentage points. Null when either rate is unknown. */
  readonly absoluteLiftPct: number | null;
  /** Lift relative to the holdout's own rate. Null when the holdout bound nobody. */
  readonly relativeLiftPct: number | null;
  /** Two-proportion z. Null when the test cannot be computed. */
  readonly zScore: number | null;
  /** Eligible people per arm still needed, when `underpowered`. */
  readonly neededPerArm: number | null;
  /**
   * What the figure covers. Owned outreach only. Ad targeting happens on the platforms, and this
   * platform has no custom-audience sync to withhold from, so a holdout member may still have
   * seen an ad: the lift understates the whole-marketing effect rather than measuring it.
   */
  readonly scope: "owned_outreach";
}

const rateOf = (arm: IncrementalityArm): number | null =>
  arm.eligible > 0 ? (arm.converted / arm.eligible) * 100 : null;

const observationOf = (arm: IncrementalityArm): IncrementalityObservation => ({
  eligible: arm.eligible,
  converted: arm.converted,
  ratePct: rateOf(arm) === null ? null : Math.round(rateOf(arm)! * 10) / 10
});

/**
 * Compare a treated arm against a withheld one.
 *
 * Two-proportion z-test with the pooled variance, which is the textbook test for two independent
 * rates. It is reported alongside the verdict so a reader can check the arithmetic rather than
 * trust the word "proven".
 */
export function incrementalityReadout(
  treated: IncrementalityArm,
  holdout: IncrementalityArm
): IncrementalityReadout {
  const base = {
    treated: observationOf(treated),
    holdout: observationOf(holdout),
    scope: "owned_outreach" as const
  };
  const nothing = {
    ...base,
    absoluteLiftPct: null,
    relativeLiftPct: null,
    zScore: null,
    neededPerArm: null
  };

  if (treated.eligible + holdout.eligible === 0) return { ...nothing, verdict: "no_demand" };
  if (holdout.eligible === 0) return { ...nothing, verdict: "no_holdout" };

  const p1 = treated.converted / treated.eligible;
  const p2 = holdout.converted / holdout.eligible;
  const absoluteLiftPct = Math.round((p1 - p2) * 100 * 10) / 10;
  const relativeLiftPct = p2 > 0 ? Math.round(((p1 - p2) / p2) * 100 * 10) / 10 : null;

  const zScore =
    treated.eligible > 0 && holdout.eligible > 0
      ? (() => {
          const pooled = (treated.converted + holdout.converted) / (treated.eligible + holdout.eligible);
          const se = Math.sqrt(pooled * (1 - pooled) * (1 / treated.eligible + 1 / holdout.eligible));
          return se > 0 ? Math.round(((p1 - p2) / se) * 100) / 100 : null;
        })()
      : null;

  const observed = { ...base, absoluteLiftPct, relativeLiftPct, zScore };

  if (treated.eligible < MIN_PER_ARM || holdout.eligible < MIN_PER_ARM) {
    // Not a finding either way. `neededPerArm` is what the smaller arm is short by, so the
    // caller can say how much longer to run rather than "no result".
    return {
      ...observed,
      verdict: "underpowered",
      neededPerArm: Math.max(MIN_PER_ARM - treated.eligible, MIN_PER_ARM - holdout.eligible)
    };
  }
  if (zScore === null) return { ...observed, verdict: "inconclusive", neededPerArm: null };
  if (Math.abs(zScore) < Z_CRITICAL) return { ...observed, verdict: "inconclusive", neededPerArm: null };
  return { ...observed, verdict: zScore > 0 ? "lift_proven" : "lift_reversed", neededPerArm: null };
}

/**
 * The window's study, read from demand rather than from sends.
 *
 * The denominator is **intention to treat**: everyone who asked for a quote in the window, split
 * by the assignment function. Counting only people a message reached would compare "people we
 * chose to contact" against "people we did not", which is not random — the sender's own targeting
 * would be measured as lift. `dist_quote_requests.state = 'converted'` is the bind, the same
 * definition `segmentValue` ranks on.
 */
export async function incrementalityFor(
  ctx: Ctx,
  since: number,
  until: number,
  holdoutBps: number
): Promise<IncrementalityReadout> {
  const salt = holdoutSalt(ctx.tenantId);
  const rows = await ctx.db
    .select({ id: schema.distQuoteRequests.id, customerId: schema.distQuoteRequests.customerId, state: schema.distQuoteRequests.state })
    .from(schema.distQuoteRequests)
    .where(
      and(
        eq(schema.distQuoteRequests.tenantId, ctx.tenantId),
        gte(schema.distQuoteRequests.createdAt, since),
        lt(schema.distQuoteRequests.createdAt, until)
      )
    );

  const treated = { eligible: 0, converted: 0 };
  const holdout = { eligible: 0, converted: 0 };
  for (const row of rows) {
    const converted = row.state === "converted" ? 1 : 0;
    // A quote request with no customer cannot be assigned to a side; counting it in either arm
    // would be inventing a person.
    if (!row.customerId) continue;
    if (isHeldOut(row.customerId, salt, holdoutBps)) {
      holdout.eligible += 1;
      holdout.converted += converted;
    } else {
      treated.eligible += 1;
      treated.converted += converted;
    }
  }
  return incrementalityReadout(treated, holdout);
}

/** The dimension a segment readout is cut on. `reason` first; `product_channel` as volume allows. */
export type SegmentKey = "reason" | "product_channel" | "global";

/**
 * An incrementality readout that also says where its arms came from: `"log"` is the durable
 * assignment record (drift-free — the arm was written when the person reached the holdout check);
 * `"recomputed"` is the `isHeldOut` fallback over demand rows (drift-exposed — a later config
 * change re-splits history). The distinction is the whole point of recording the counterfactual,
 * so it rides on every cell rather than being inferred.
 */
export interface SegmentReadout extends IncrementalityReadout {
  readonly source: "log" | "recomputed";
}

/**
 * Incrementality cut by segment, from the DURABLE assignment log (ADR-0131,
 * docs/specs/acquisition-uplift-design.md §3.5).
 *
 * `incrementalityFor` recomputes arms by re-hashing demand rows — correct only while the study
 * config never changes, and global. This reads the arm that was written down at decision time, so
 * it survives a `holdoutBps` change and cuts by the dimensions recorded alongside the arm. The
 * estimator (`incrementalityReadout`) is fed untouched: same floor, same z-test, same honest
 * verdicts. It never fabricates a cell — an empty or thin segment yields the estimator's own
 * `underpowered` / `no_holdout` / `no_demand`.
 *
 * Two rules keep it honest:
 *
 * 1. **Only the same study is combined.** Rows carry the `holdoutBps` in force when they were
 *    written; a query at a different bps finds no rows for that study and falls back to the
 *    recompute, labelled. A config change starts a new study; its arms are never mixed with the
 *    old one's.
 * 2. **ITT counts people, not log rows.** The sender re-records a member every sweep, so counting
 *    rows would inflate `n` with non-independent observations and manufacture significance. Each
 *    randomised person is counted once per (segment, arm); the conversion join is the same ITT
 *    truth `incrementalityFor` uses.
 */
export async function segmentIncrementalityFor(
  ctx: Ctx,
  since: number,
  until: number,
  holdoutBps: number,
  segment: SegmentKey
): Promise<Map<string, SegmentReadout>> {
  const assignments = await ctx.db
    .select()
    .from(schema.signalHoldoutAssignments)
    .where(
      and(
        eq(schema.signalHoldoutAssignments.tenantId, ctx.tenantId),
        gte(schema.signalHoldoutAssignments.ts, since),
        lt(schema.signalHoldoutAssignments.ts, until),
        eq(schema.signalHoldoutAssignments.holdoutBps, holdoutBps)
      )
    );

  // Pre-deploy history has no durable arm. Fall back to the drift-exposed recompute and label it.
  // Only the global study is recomputable: `reason` and `product_channel` are decision-time
  // dimensions the demand rows never carried, so there is no honest per-segment recompute.
  if (assignments.length === 0) {
    if (segment !== "global") return new Map();
    const recomputed = await incrementalityFor(ctx, since, until, holdoutBps);
    return new Map([["global", { ...recomputed, source: "recomputed" }]]);
  }

  // The conversion truth: distinct customers with a converted quote request in the window — the
  // same bind definition `incrementalityFor` and `segmentValue` rank on.
  const convertedRows = await ctx.db
    .select({ customerId: schema.distQuoteRequests.customerId })
    .from(schema.distQuoteRequests)
    .where(
      and(
        eq(schema.distQuoteRequests.tenantId, ctx.tenantId),
        eq(schema.distQuoteRequests.state, "converted"),
        gte(schema.distQuoteRequests.createdAt, since),
        lt(schema.distQuoteRequests.createdAt, until)
      )
    );
  const converted = new Set<string>();
  for (const r of convertedRows) if (r.customerId) converted.add(r.customerId);

  // Distinct people per (segmentValue, arm).
  const cells = new Map<string, { treated: Set<string>; holdout: Set<string> }>();
  for (const row of assignments) {
    if (row.arm !== "treated" && row.arm !== "holdout") continue;
    const key =
      segment === "global"
        ? "global"
        : segment === "reason"
          ? row.reason
          : row.productId && row.channelId
            ? `${row.productId}:${row.channelId}`
            : null;
    if (key === null) continue;
    let cell = cells.get(key);
    if (!cell) {
      cell = { treated: new Set(), holdout: new Set() };
      cells.set(key, cell);
    }
    cell[row.arm].add(row.customerId);
  }

  const out = new Map<string, SegmentReadout>();
  for (const [key, cell] of cells) {
    const treatedConverted = [...cell.treated].filter((id) => converted.has(id)).length;
    const holdoutConverted = [...cell.holdout].filter((id) => converted.has(id)).length;
    const readout = incrementalityReadout(
      { eligible: cell.treated.size, converted: treatedConverted },
      { eligible: cell.holdout.size, converted: holdoutConverted }
    );
    out.set(key, { ...readout, source: "log" });
  }
  return out;
}

/**
 * Empirical-Bayes shrink constant for the measured-uplift weight (spec §3.6; two-way door per
 * §7). Set equal to MIN_PER_ARM so a segment exactly at the evidence floor carries half its
 * measured lift (n/(n + k) = 200/400); the weight grows toward the full lift as evidence
 * accumulates, so a thin segment is never trusted the way a thick one is.
 */
export const SHRINK_K = 200;

/**
 * The rank multiplier from one segment's measured uplift (ADR-0131 MIGRATE M1, spec §3.6):
 *
 *   upliftWeight = the segment cleared the floor with a PROVEN lift
 *                ? clamp(1 + absoluteLiftPct × n/(n + SHRINK_K), 0.5, 2)
 *                : exactly 1.0        (n = the smaller arm's eligible count)
 *
 * The honest edges, all deliberate:
 *
 * - Only `lift_proven` moves the rank. `underpowered`, `inconclusive`, `no_holdout` and
 *   `no_demand` → exactly 1.0 → the rank is exactly ADR-0130: a cold start is v0 by
 *   construction, not by luck.
 * - `lift_reversed` → exactly 1.0, NEVER a negative weight. A reversed segment is a guardrail
 *   event (alert + operator-gated stop, spec §5), not a silent demotion into oblivion.
 * - `absoluteLiftPct` is in percentage points, used verbatim per spec §3.6, and the [0.5, 2]
 *   clamp is the same blast-radius discipline the value weight carries: one proven segment
 *   saturates at 2× rather than owning the send cap.
 */
export function upliftWeight(readout: SegmentReadout): number {
  if (readout.verdict !== "lift_proven") return 1;
  if (readout.treated.eligible < MIN_PER_ARM || readout.holdout.eligible < MIN_PER_ARM) return 1;
  if (readout.absoluteLiftPct === null) return 1;
  const n = Math.min(readout.treated.eligible, readout.holdout.eligible);
  const w = 1 + readout.absoluteLiftPct * (n / (n + SHRINK_K));
  return Math.min(2, Math.max(0.5, w));
}
