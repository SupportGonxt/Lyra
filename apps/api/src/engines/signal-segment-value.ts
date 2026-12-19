/**
 * Segment value — what a targeting cohort is actually worth, and what is not known about it.
 *
 * ## Why the formula is split in two
 *
 * The obvious ranking is expected value:
 *
 *     EV = P(bind | segment) x commission_per_policy - cac_per_policy
 *
 * Two of those three terms are measured in this database exactly: a bound policy is a
 * `dist_quote_requests` row in state `converted`, and commission is stamped on the quote
 * response at sale (`commission_minor`). The third is not. `signal_campaigns` stores a
 * `budget_json`, never actual spend, and the only cost-per-acquisition this platform
 * computes is `cost_per_acquisition` in `north_snapshots` — one number for the tenant and
 * period, not per segment.
 *
 * So an EV-only API would have to either default CAC or refuse everything. Defaulting it
 * is the failure this whole programme keeps finding: a number that outlived the check that
 * would have caught it. Refusing everything is true and useless.
 *
 * The split is therefore:
 *
 *   contributionPerRequest = P(bind | segment) x commission_per_policy   ALWAYS computed
 *   ev                     = contribution - cac                          ONLY when a CAC is supplied
 *
 * A segment with no CAC is **ranked last and labelled incomplete**, never ranked as though
 * the cost were zero — ranking on contribution alone and calling it "value" would put the
 * most expensive lead at the top.
 *
 * ## What this deliberately does not do
 *
 * It does not model, infer or estimate. There is no model call, no shrinkage, no smoothing.
 * P(bind) is `converted / requests` and it says so, including when `requests` is small —
 * the cell carries its denominator so a reader can see the sample for themselves rather
 * than trusting a rate with one request behind it.
 */
import { and, eq, gte, isNotNull, inArray } from "drizzle-orm";
import type { Ctx } from "@lyra/core";
import { schema } from "@lyra/db";

/** Money in minor units, per the platform convention. */
export interface SegmentValue {
  productId: string;
  channelId: string;
  /** Requests in the window. The denominator, always visible. */
  requests: number;
  /** Requests that became a policy — `state = 'converted'`. */
  bound: number;
  /** `bound / requests`, 0-100, rounded. */
  bindRate: number;
  /**
   * Mean commission per bound policy, minor units. Null when nothing has bound yet —
   * which is **not** zero: an unproven segment has no measured commission, and writing 0
   * would rank it with the segments that provably earn nothing.
   */
  commissionPerPolicyMinor: number | null;
  /**
   * `bindRate x commissionPerPolicy`, minor units per request. Always present when
   * commission is known. This is the measurable ranking.
   */
  contributionPerRequestMinor: number | null;
  /** `contribution - cac`, minor units per request. Null without a CAC. */
  evPerRequestMinor: number | null;
  /** The CAC the caller supplied for this segment, if any. */
  cacPerRequestMinor: number | null;
  /**
   * Terms the ranking is missing. Empty means the EV is real. A non-empty list means the
   * segment is ranked last and must not be read as a value judgement.
   */
  incomplete: ("no_binds" | "no_cac")[];
}

export interface SegmentValueResult {
  segments: SegmentValue[];
  since: number;
  /** True when at least one segment had a CAC, so an EV ranking exists at all. */
  evRanked: boolean;
}

export interface SegmentValueOptions {
  days?: number;
  /**
   * Actual cost per request, per segment. Supplied by whatever system knows the spend —
   * this engine will not invent it. Keyed `${productId}:${channelId}` or by channel.
   */
  cacPerRequestMinor?: Record<string, number>;
}

/**
 * Rank `product line x channel` by what it returns.
 *
 * ponytail: three indexed reads and the arithmetic in JS, matching `latentDemand` and
 * `attributeCounts`. The volume is bounded by the window; a SQL `GROUP BY` would need the
 * rate computed twice (once for the rate, once for the eligibility check) and read worse.
 */
export async function segmentValue(
  ctx: Ctx,
  opts: SegmentValueOptions = {}
): Promise<SegmentValueResult> {
  const days = opts.days ?? 90;
  const since = ctx.now - days * 24 * 60 * 60 * 1000;
  const cac = opts.cacPerRequestMinor ?? {};

  const requests = await ctx.db
    .select({
      id: schema.distQuoteRequests.id,
      productId: schema.distQuoteRequests.productId,
      channelId: schema.distQuoteRequests.channelId,
      state: schema.distQuoteRequests.state
    })
    .from(schema.distQuoteRequests)
    .where(
      and(eq(schema.distQuoteRequests.tenantId, ctx.tenantId), gte(schema.distQuoteRequests.createdAt, since))
    );

  const cells = new Map<string, { productId: string; channelId: string; requests: number; bound: number }>();
  const boundIds: string[] = [];
  for (const r of requests) {
    const key = `${r.productId}:${r.channelId}`;
    let cell = cells.get(key);
    if (!cell) {
      cell = { productId: r.productId, channelId: r.channelId, requests: 0, bound: 0 };
      cells.set(key, cell);
    }
    cell.requests += 1;
    if (r.state === "converted") {
      cell.bound += 1;
      boundIds.push(r.id);
    }
  }

  if (cells.size === 0) return { segments: [], since, evRanked: false };

  // Commission is stamped on the response at sale, so it is read from the sold rows rather
  // than recomputed from today's rate card — the same discipline as campaign-plan.
  const commissionByRequest = new Map<string, number>();
  if (boundIds.length > 0) {
    const sold = await ctx.db
      .select({
        requestId: schema.distQuoteResponses.requestId,
        commissionMinor: schema.distQuoteResponses.commissionMinor
      })
      .from(schema.distQuoteResponses)
      .where(
        and(
          eq(schema.distQuoteResponses.tenantId, ctx.tenantId),
          inArray(schema.distQuoteResponses.requestId, boundIds),
          // The SOLD row, not merely a quoted one. A request can attract several quoted
          // responses and only one of them sold; taking any quoted row's commission would
          // average a losing quote's commission into the return on a policy that was
          // actually sold.
          isNotNull(schema.distQuoteResponses.soldAt)
        )
      );
    for (const s of sold) {
      if (s.commissionMinor === null) continue;
      commissionByRequest.set(s.requestId, s.commissionMinor);
    }
  }

  const segments: SegmentValue[] = [];
  // Commission per request, accumulated per cell from the bound requests only.
  const commissionSum = new Map<string, number>();
  const commissionCount = new Map<string, number>();
  for (const r of requests) {
    if (r.state !== "converted") continue;
    const c = commissionByRequest.get(r.id);
    if (c === undefined) continue;
    const key = `${r.productId}:${r.channelId}`;
    commissionSum.set(key, (commissionSum.get(key) ?? 0) + c);
    commissionCount.set(key, (commissionCount.get(key) ?? 0) + 1);
  }

  for (const [key, cell] of cells) {
    const bindRate = cell.requests === 0 ? 0 : Math.round((cell.bound / cell.requests) * 100);
    const n = commissionCount.get(key) ?? 0;
    const commissionPerPolicyMinor =
      n === 0 ? null : Math.round((commissionSum.get(key) ?? 0) / n);
    const contributionPerRequestMinor =
      commissionPerPolicyMinor === null
        ? null
        : Math.round((commissionPerPolicyMinor * cell.bound) / Math.max(cell.requests, 1));

    const supplied = cac[key] ?? cac[cell.channelId];
    const cacPerRequestMinor = supplied === undefined ? null : supplied;

    const incomplete: SegmentValue["incomplete"] = [];
    // A segment with no bind has no measured commission: a zero would rank it as though it
    // provably earned nothing, which is a different claim from "not yet measured".
    if (cell.bound === 0 || commissionPerPolicyMinor === null) incomplete.push("no_binds");
    if (cacPerRequestMinor === null) incomplete.push("no_cac");

    const evPerRequestMinor =
      contributionPerRequestMinor === null || cacPerRequestMinor === null
        ? null
        : contributionPerRequestMinor - cacPerRequestMinor;

    segments.push({
      productId: cell.productId,
      channelId: cell.channelId,
      requests: cell.requests,
      bound: cell.bound,
      bindRate,
      commissionPerPolicyMinor,
      contributionPerRequestMinor,
      evPerRequestMinor,
      cacPerRequestMinor,
      incomplete
    });
  }

  // Complete segments first, ordered by EV; then the incomplete ones, ordered by what is
  // measurable and never presented as a value ranking.
  segments.sort((a, b) => {
    const aComplete = a.incomplete.length === 0;
    const bComplete = b.incomplete.length === 0;
    if (aComplete !== bComplete) return aComplete ? -1 : 1;
    if (a.evPerRequestMinor !== null && b.evPerRequestMinor !== null) {
      return b.evPerRequestMinor - a.evPerRequestMinor;
    }
    return (b.contributionPerRequestMinor ?? -1) - (a.contributionPerRequestMinor ?? -1);
  });

  return { segments, since, evRanked: segments.some((s) => s.evPerRequestMinor !== null) };
}
