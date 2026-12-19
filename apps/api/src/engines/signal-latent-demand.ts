/**
 * Latent demand — the quotes the panel would not give.
 *
 * `panel_response_rate` measures this in aggregate and throws the detail away. The detail
 * is the most useful demand signal this platform holds, because it is **revealed
 * preference with a refusal attached**: the customer filled in a form, consented, and the
 * market declined to price them. No competitor can buy that, and no model can invent it.
 *
 * ## What counts as latent demand
 *
 * NOT "`responded_count` is zero". That counter counts every answer, and a decline is an
 * answer — `quoteResponses.state` is `quoted|declined|referred|timeout|error`, and the
 * schema comment says declines are kept deliberately as the panel's quality signal. So a
 * request the whole panel declined has `responded_count > 0` and is still unquoted.
 *
 * The definition here is the one that means what the name says: **a request that no
 * provider would put a price on.** That needs a `quoted` response, not just an answer.
 *
 * ## Why this is a query and not an AI feature
 *
 * The answer is arithmetic over rows the tenant already stores. A model asked to "sense
 * latent demand" would produce a sentence; this produces a count that a person can check
 * against the database. Where the count is thin the cell is suppressed rather than
 * narrated — a cell of four people is not a demand signal, and saying so is the whole
 * discipline of `k-anonymity.ts`.
 */
import { and, eq, gte, inArray } from "drizzle-orm";
import { DEFAULT_K_FLOOR } from "@lyra/core";
import type { Ctx } from "@lyra/core";
import { schema } from "@lyra/db";

/** Every response state that is an answer without a price. Order is significance. */
const UNPRICED_STATES = ["declined", "referred", "timeout", "error"] as const;

export interface UnpricedReason {
  /** `declined` | `referred` | `timeout` | `error`, or `no_answer` when nothing came back. */
  reason: string;
  /** The provider's own words where one was given. Null on `no_answer`. */
  declineReason: string | null;
  count: number;
}

export interface LatentCell {
  productId: string;
  channelId: string;
  /** Requests in the window. */
  requests: number;
  /** Requests in the window that no provider priced. */
  unpriced: number;
  /** `unpriced / requests`, 0-100, rounded. */
  unpricedRate: number;
  /** Why, in the panel's own terms. Empty when suppressed. */
  reasons: UnpricedReason[];
  /**
   * True when `unpriced` fell below the k floor. The counts are withheld rather than
   * reported small: a cell of four is not a demand signal, and rounding it up to a number
   * a person would act on is how a thin sample becomes a media budget.
   */
  suppressed: boolean;
}

export interface LatentDemandResult {
  cells: LatentCell[];
  /** Requests examined. Not the tenant's whole history — the window's. */
  requestsConsidered: number;
  unpricedConsidered: number;
  floor: number;
  /** Window start, epoch ms. */
  since: number;
}

export interface LatentDemandOptions {
  /** Trailing window in days. Default 90 — one renewal quarter. */
  days?: number;
  /** k floor. Defaults to the platform floor; a caller may raise it, never lower it. */
  floor?: number;
}

/**
 * Group unpriced requests by product line and channel.
 *
 * ponytail: three scans and the grouping in JS, like `attributeCounts` — the volume is
 * bounded by the window, and a `NOT EXISTS` correlated subquery per request would be
 * slower on SQLite than two indexed reads. Upgrade path is a covering index on
 * `(tenant_id, request_id, state)` the day this shows up in a profile.
 */
export async function latentDemand(
  ctx: Ctx,
  opts: LatentDemandOptions = {}
): Promise<LatentDemandResult> {
  const days = opts.days ?? 90;
  // A caller may raise the floor; the platform floor is the ceiling on how permissive it
  // may be. `Math.max` rather than the caller's value alone, because a tenant-tuned floor
  // of 1 would un-suppress every single-person cell.
  const floor = Math.max(opts.floor ?? DEFAULT_K_FLOOR, DEFAULT_K_FLOOR);
  const since = ctx.now - days * 24 * 60 * 60 * 1000;

  const requests = await ctx.db
    .select({
      id: schema.distQuoteRequests.id,
      productId: schema.distQuoteRequests.productId,
      channelId: schema.distQuoteRequests.channelId
    })
    .from(schema.distQuoteRequests)
    .where(and(eq(schema.distQuoteRequests.tenantId, ctx.tenantId), gte(schema.distQuoteRequests.createdAt, since)));

  if (requests.length === 0) {
    return { cells: [], requestsConsidered: 0, unpricedConsidered: 0, floor, since };
  }

  const ids = requests.map((r) => r.id);

  // Priced: any provider that actually quoted. This is the line that makes the definition
  // right — a decline reads as unpriced even though it is a response.
  const priced = await ctx.db
    .select({ requestId: schema.distQuoteResponses.requestId })
    .from(schema.distQuoteResponses)
    .where(
      and(
        eq(schema.distQuoteResponses.tenantId, ctx.tenantId),
        eq(schema.distQuoteResponses.state, "quoted"),
        inArray(schema.distQuoteResponses.requestId, ids)
      )
    );
  const pricedSet = new Set(priced.map((p) => p.requestId));

  const reasons = await ctx.db
    .select({
      requestId: schema.distQuoteResponses.requestId,
      state: schema.distQuoteResponses.state,
      declineReason: schema.distQuoteResponses.declineReason
    })
    .from(schema.distQuoteResponses)
    .where(
      and(
        eq(schema.distQuoteResponses.tenantId, ctx.tenantId),
        inArray(schema.distQuoteResponses.state, [...UNPRICED_STATES]),
        inArray(schema.distQuoteResponses.requestId, ids)
      )
    );

  // requestId -> its unpriced reasons
  const byRequest = new Map<string, Map<string, UnpricedReason>>();
  for (const r of reasons) {
    const key = `${r.state}\u0000${r.declineReason ?? ""}`;
    let m = byRequest.get(r.requestId);
    if (!m) {
      m = new Map();
      byRequest.set(r.requestId, m);
    }
    const prior = m.get(key);
    if (prior) prior.count += 1;
    else m.set(key, { reason: r.state, declineReason: r.declineReason ?? null, count: 1 });
  }

  const cells = new Map<string, LatentCell>();
  let unpricedConsidered = 0;
  for (const req of requests) {
    const key = `${req.productId}\u0000${req.channelId}`;
    let cell = cells.get(key);
    if (!cell) {
      cell = {
        productId: req.productId,
        channelId: req.channelId,
        requests: 0,
        unpriced: 0,
        unpricedRate: 0,
        reasons: [],
        suppressed: false
      };
      cells.set(key, cell);
    }
    cell.requests += 1;
    if (pricedSet.has(req.id)) continue;
    cell.unpriced += 1;
    unpricedConsidered += 1;
    const why = byRequest.get(req.id);
    // No response at all is its own reason and it is NOT the same as a decline: a panel
    // that never answered is a fanout problem, one that answered "no" is an appetite
    // problem, and they need different fixes.
    if (!why || why.size === 0) {
      const prior = cell.reasons.find((x) => x.reason === "no_answer");
      if (prior) prior.count += 1;
      else cell.reasons.push({ reason: "no_answer", declineReason: null, count: 1 });
      continue;
    }
    for (const r of why.values()) {
      const prior = cell.reasons.find(
        (x) => x.reason === r.reason && x.declineReason === r.declineReason
      );
      if (prior) prior.count += r.count;
      else cell.reasons.push({ ...r });
    }
  }

  const out: LatentCell[] = [];
  for (const cell of cells.values()) {
    // A line the panel priced in full is not latent demand. Listing it at 0% would pad
    // the view with rows that say "nothing to see", and a reader scanning for the worst
    // rate would have to filter them out by hand.
    if (cell.unpriced === 0) continue;
    cell.unpricedRate = cell.requests === 0 ? 0 : Math.round((cell.unpriced / cell.requests) * 100);
    if (cell.unpriced < floor) {
      // Suppressed, and it says so. The request count stays visible — that is the tenant's
      // own traffic and carries no personal data — while the reasons are withheld.
      out.push({ ...cell, reasons: [], suppressed: true });
      continue;
    }
    cell.reasons.sort((a, b) => b.count - a.count);
    out.push(cell);
  }

  // Highest rate first: where the market refuses most often is where the demand is least
  // served. Ties break on volume, because a 100% rate over three requests is noise.
  out.sort((a, b) => b.unpricedRate - a.unpricedRate || b.unpriced - a.unpriced);

  return {
    cells: out,
    requestsConsidered: requests.length,
    unpricedConsidered,
    floor,
    since
  };
}
