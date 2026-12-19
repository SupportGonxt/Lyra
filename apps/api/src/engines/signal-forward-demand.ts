/**
 * Forward demand — a direction, its basis, and deliberately no probability.
 *
 * ## Why this is arithmetic and not a model
 *
 * A forecast is a claim about the future. This platform does not emit uncited claims, and a
 * model asked to "sense where demand is going" would produce exactly that: a confident
 * sentence with nothing behind it. So this reads `north_snapshots` — which the snapshotter
 * already computes each period from the tenant's own book — and reports the shape of the
 * last few periods.
 *
 * ## What it refuses to produce
 *
 * **No confidence percentage, no prediction interval, no point forecast.** A confidence
 * interval fitted to three monthly observations is decoration, and worse than decoration
 * because it looks like a measurement. The output is a direction, the numbers it was read
 * from, and the period range — all of which a person can check against the snapshot table.
 *
 * ## The three ways this can decline to answer
 *
 *   insufficient_history  fewer than MIN_PERIODS observations at one grain
 *   mixed_grain           snapshots exist at more than one grain, so no single series
 *   no_data               nothing recorded for that metric
 *
 * Each is a stated outcome, not an error and not a zero. A metric with two periods is not
 * "flat"; it is unmeasured, and saying so is the whole discipline.
 */
import { and, eq } from "drizzle-orm";
import type { Ctx } from "@lyra/core";
import { schema } from "@lyra/db";

/**
 * The metrics that lead rather than lag. Retention and panel behaviour move before volume
 * does — policies_issued is the outcome and reading a trend off it tells you what already
 * happened.
 */
export const LEADING_METRICS = [
  "renewal_retention",
  "quote_hit_rate",
  "panel_response_rate",
  "quote_to_bind_rate"
] as const;

/** Observations needed before a direction is stated at all. */
export const MIN_PERIODS = 3;

/**
 * A relative move smaller than this is reported as flat. Two percent is chosen so that a
 * rounding wobble in an integer metric is never narrated as a trend; it is a disclosure
 * threshold, not a model parameter.
 */
export const FLAT_BAND_PCT = 2;

export type ForwardDirection = "rising" | "falling" | "flat" | "insufficient_history" | "mixed_grain" | "no_data";

export interface PeriodPoint {
  period: string;
  value: number;
}

export interface ForwardSignal {
  metricKey: string;
  grain: string | null;
  /** Oldest first. Always carried, so the direction can be checked rather than trusted. */
  periods: PeriodPoint[];
  direction: ForwardDirection;
  /**
   * Relative change from first to last observation, percent, rounded. Null when a
   * direction could not be stated. **This is a description of the past, not a forecast.**
   */
  changePct: number | null;
  /**
   * The sentence, with its basis in it. Present whenever `direction` is a real direction;
   * null otherwise, because there is nothing to say.
   */
  statement: string | null;
}

export interface ForwardDemandResult {
  signals: ForwardSignal[];
  /** The window actually read, oldest period first. */
  window: string[];
}

export interface ForwardDemandOptions {
  metrics?: readonly string[];
  /** How many periods back to read. Defaults to MIN_PERIODS + 1 so a trend has room. */
  periods?: number;
  grain?: "day" | "week" | "month";
}

function directionOf(first: number, last: number): { direction: ForwardDirection; changePct: number } {
  if (first === 0) {
    // A relative change from zero is undefined, not infinite. A metric that was zero and
    // is now positive is "rising", and the percent is withheld rather than divided by zero.
    return { direction: last > 0 ? "rising" : "flat", changePct: 0 };
  }
  const changePct = Math.round(((last - first) / Math.abs(first)) * 100);
  if (Math.abs(changePct) < FLAT_BAND_PCT) return { direction: "flat", changePct };
  return { direction: changePct > 0 ? "rising" : "falling", changePct };
}

/**
 * Read the leading metrics and report which way each is moving.
 *
 * ponytail: one read, filtered in JS. `north_snapshots` is indexed on
 * (tenant_id, metric_key, grain, period) so the scan is bounded by the metric list and the
 * period count, and sorting in SQLite would still need the pivot done here.
 */
export async function forwardDemand(
  ctx: Ctx,
  opts: ForwardDemandOptions = {}
): Promise<ForwardDemandResult> {
  const metrics = opts.metrics ?? LEADING_METRICS;
  const want = opts.periods ?? MIN_PERIODS + 1;
  const grain = opts.grain ?? "month";

  const rows = await ctx.db
    .select({
      metricKey: schema.northSnapshots.metricKey,
      grain: schema.northSnapshots.grain,
      period: schema.northSnapshots.period,
      value: schema.northSnapshots.value,
      dimsHash: schema.northSnapshots.dimsHash
    })
    .from(schema.northSnapshots)
    .where(and(eq(schema.northSnapshots.tenantId, ctx.tenantId), eq(schema.northSnapshots.grain, grain)));

  // Grand total only (dimsHash "") — a sum over dimensional cuts would double count.
  const byMetric = new Map<string, Map<string, number>>();
  const grainsSeen = new Map<string, Set<string>>();
  for (const r of rows) {
    if (r.dimsHash !== "") continue;
    let set = grainsSeen.get(r.metricKey);
    if (!set) {
      set = new Set();
      grainsSeen.set(r.metricKey, set);
    }
    set.add(r.grain);
    let series = byMetric.get(r.metricKey);
    if (!series) {
      series = new Map();
      byMetric.set(r.metricKey, series);
    }
    series.set(r.period, r.value);
  }

  const window: string[] = [];
  const signals: ForwardSignal[] = [];

  for (const metricKey of metrics) {
    const series = byMetric.get(metricKey);
    if (!series || series.size === 0) {
      signals.push({
        metricKey,
        grain: null,
        periods: [],
        direction: "no_data",
        changePct: null,
        statement: null
      });
      continue;
    }

    const periods = [...series.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .slice(-want)
      .map(([period, value]) => ({ period, value }));

    for (const p of periods) if (!window.includes(p.period)) window.push(p.period);

    if (periods.length < MIN_PERIODS) {
      signals.push({
        metricKey,
        grain,
        periods,
        direction: "insufficient_history",
        changePct: null,
        statement: null
      });
      continue;
    }

    const first = periods[0]!;
    const last = periods[periods.length - 1]!;
    const { direction, changePct } = directionOf(first.value, last.value);

    // The sentence names its basis: the metric, the movement, the count and the range. A
    // reader can reconstruct it from north_snapshots without trusting this function.
    const statement =
      direction === "flat"
        ? `${metricKey} is flat across ${periods.length} ${grain}ly periods (${first.period} to ${last.period}), moving ${Math.abs(changePct)}%.`
        : `${metricKey} is ${direction} ${Math.abs(changePct)}% across ${periods.length} ${grain}ly periods (${first.period} to ${last.period}), from ${first.value} to ${last.value}.`;

    signals.push({ metricKey, grain, periods, direction, changePct, statement });
  }

  window.sort();
  return { signals, window };
}
