import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { schema } from "@lyra/db";
import { audit, badRequest, emit, notFound, type Ctx } from "@lyra/core";
import { one } from "../rows.js";

// docs/30 SIGNAL 4. An experiment's readout: per arm, how many were exposed
// and how many converted; per variant, the probability it beats control. The
// verdict waits for the minimum sample on every arm, then needs the answer to
// be clear (≥95% one way, ≤5% the other) — below that it keeps running.

export interface Arm {
  samples: number;
  conversions: number;
}

export interface Readout {
  verdict: "running" | "won" | "lost";
  winner: string | null;
  samples: Record<string, number>;
  rateBps: Record<string, number>;
  /** The best variant's rate minus control's, in basis points. */
  upliftBps: number;
  /** The best variant's probability of beating control, in basis points. */
  probabilityToBeatControlBps: number;
  stoppedBy: "min_sample_and_confidence" | null;
  /**
   * How many variant-vs-control comparisons were made. Each is a test, and a set of tests
   * is not one test — see `alphaCorrectedBps`.
   */
  comparisons: number;
  /**
   * The significance threshold actually applied, in basis points, after correcting for the
   * number of comparisons (Bonferroni: alpha / m).
   *
   * Without this, testing five variants at a 95% threshold gives roughly a 23% chance of at
   * least one false winner, not 5%. The platform's rule is that a claim must be supported by
   * the evidence, and "we tried five things and the best one looked good" is not.
   */
  alphaCorrectedBps: number;
  /**
   * Why the numbers cannot carry a verdict, if they cannot. Empty when they can.
   *
   * The readout uses a normal approximation to the two proportions, which is only sound when
   * each arm has at least five expected conversions AND five expected non-conversions. Below
   * that the approximation is decorative, and a "won" from it would be a number that outlived
   * the check that should have caught it.
   */
  invalid: string[];
  /**
   * The smallest absolute uplift, in basis points, that this sample size could detect at the
   * standard 80% power. Null when control has no measurable rate or the sample is too small
   * for any uplift to be detectable.
   *
   * This is the number that stops "running" being read as "no effect": at a given n, a 300bp
   * true lift may be invisible, and a planner deciding whether to keep waiting needs to know
   * which.
   */
  canDetectBps: number | null;
}

const CLEAR = 0.95;

/** Φ, via Abramowitz–Stegun 7.1.26 (error under 1.5e-7). */
function normalCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/** P(variant's rate > control's), normal approximation to the two proportions. */
export function probabilityToBeat(control: Arm, variant: Arm): number {
  if (control.samples <= 0 || variant.samples <= 0) return 0.5;
  const pc = control.conversions / control.samples;
  const pv = variant.conversions / variant.samples;
  const se = Math.sqrt((pc * (1 - pc)) / control.samples + (pv * (1 - pv)) / variant.samples);
  if (se === 0) return pv > pc ? 1 : pv < pc ? 0 : 0.5;
  return normalCdf((pv - pc) / se);
}

/** The standard normal quantile, by bisection on `normalCdf`. Accurate to ~1e-9 over the
 *  range a sample-size calculation uses, and short enough to read. */
function normalQuantile(p: number): number {
  if (p <= 0) return -8;
  if (p >= 1) return 8;
  let lo = -8;
  let hi = 8;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (normalCdf(mid) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Samples needed **per arm** to detect `p2 - p1` against `p1`, at the given significance and
 * power. The standard two-proportion formula with equal arms:
 *
 *   n = (z_{1-alpha/2} + z_power)^2 * (p1(1-p1) + p2(1-p2)) / (p2 - p1)^2
 */
export function requiredSamplesPerArm(p1: number, p2: number, alpha = 0.05, power = 0.8): number {
  const delta = Math.abs(p2 - p1);
  if (delta === 0) return Number.POSITIVE_INFINITY;
  const zAlpha = normalQuantile(1 - alpha / 2);
  const zPower = normalQuantile(power);
  const variance = p1 * (1 - p1) + p2 * (1 - p2);
  return Math.ceil(((zAlpha + zPower) ** 2 * variance) / (delta * delta));
}

/**
 * The smallest absolute uplift this many samples per arm could detect at 80% power.
 *
 * Found by bisection over the uplift: the answer is the one whose required sample size is
 * exactly what is on hand. Null when control has no measurable rate — with a zero baseline
 * every relative effect is undefined, and with a tiny one no realistic experiment detects it.
 */
export function minimumDetectableUplift(control: Arm, alpha = 0.05, power = 0.8): number | null {
  if (control.samples <= 0) return null;
  const p1 = control.conversions / control.samples;
  if (p1 <= 0 || p1 >= 1) return null;
  // Required sample size DECREASES as the effect grows, so `fits` is monotone increasing in
  // delta: small effects do not fit the sample on hand, large ones do. The answer is the
  // smallest delta that fits, found with lo = not-fitting and hi = fitting.
  const fits = (delta: number) => requiredSamplesPerArm(p1, Math.min(0.9999, p1 + delta), alpha, power) <= control.samples;
  const maxDelta = 1 - p1 - 0.0001;
  // Even the largest possible effect is invisible at this sample size.
  if (!fits(maxDelta)) return null;
  let lo = 0;
  let hi = maxDelta;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) hi = mid;
    else lo = mid;
  }
  return Math.round(hi * 10_000);
}

const bps = (arm: Arm) => (arm.samples > 0 ? Math.round((arm.conversions / arm.samples) * 10_000) : 0);

/**
 * Arms keyed by variant key; `control` is the baseline every other arm is read against.
 *
 * Three corrections are applied that the earlier version did not, each for the same reason:
 * a verdict is a claim, and a claim must be one the evidence supports.
 *
 *  1. **Multiple comparisons.** Every variant is tested against control. Five variants at a
 *     95% threshold carry roughly a 23% chance of at least one false "winner". The threshold
 *     is Bonferroni-corrected (alpha / m), so adding variants makes it harder to win, not
 *     easier — which is the opposite of what a dashboard that highlights the best-performing
 *     arm quietly does.
 *  2. **Approximation validity.** The normal approximation is only sound with at least five
 *     expected conversions AND five expected non-conversions per arm. Below that no verdict
 *     is emitted at all, and `invalid` says which arm failed.
 *  3. **Detectability.** `canDetectBps` states the smallest uplift this sample could see, so
 *     "running" is not read as "no effect" when the experiment simply cannot see the effect.
 */
export function readout(
  arms: Record<string, Arm>,
  minSample: number,
  opts: { alpha?: number; power?: number } = {}
): Readout {
  const alpha = opts.alpha ?? 1 - CLEAR;
  const power = opts.power ?? 0.8;
  const control = arms.control ?? { samples: 0, conversions: 0 };
  const variants = Object.keys(arms).filter((k) => k !== "control");
  const chances = variants.map((k) => ({ key: k, p: probabilityToBeat(control, arms[k]!) }));
  const best = chances.reduce<{ key: string; p: number } | null>((a, c) => (!a || c.p > a.p ? c : a), null);
  const ready = Object.values(arms).every((a) => a.samples >= minSample);

  // Bonferroni. With one comparison this is the old threshold exactly, which is why the
  // single-variant experiments behave as they always did.
  const comparisons = variants.length;
  const alphaCorrected = comparisons === 0 ? alpha : alpha / comparisons;

  // Validity, per arm, on the counts the approximation actually assumes.
  const invalid: string[] = [];
  for (const [key, arm] of Object.entries(arms)) {
    if (arm.samples <= 0) {
      invalid.push(`${key}: no samples`);
      continue;
    }
    const p = arm.conversions / arm.samples;
    const expectedConv = arm.samples * p;
    const expectedNone = arm.samples * (1 - p);
    if (expectedConv < 5 || expectedNone < 5) {
      invalid.push(
        `${key}: expected ${Math.floor(expectedConv)} conversions and ${Math.floor(expectedNone)} non-conversions are too few for the normal approximation`
      );
    }
  }

  const verdict = !ready || !best || invalid.length > 0
    ? "running"
    : best.p >= 1 - alphaCorrected
      ? "won"
      : chances.every((c) => c.p <= alphaCorrected)
        ? "lost"
        : "running";

  return {
    verdict,
    winner: verdict === "won" ? best!.key : null,
    samples: Object.fromEntries(Object.entries(arms).map(([k, a]) => [k, a.samples])),
    rateBps: Object.fromEntries(Object.entries(arms).map(([k, a]) => [k, bps(a)])),
    upliftBps: best ? bps(arms[best.key]!) - bps(control) : 0,
    probabilityToBeatControlBps: best ? Math.round(best.p * 10_000) : 5_000,
    stoppedBy: verdict === "running" ? null : "min_sample_and_confidence",
    comparisons,
    alphaCorrectedBps: Math.round(alphaCorrected * 10_000),
    invalid,
    canDetectBps: minimumDetectableUplift(control, alphaCorrected, power)
  };
}

/* ------------------------------------------------------- from attribution */

/**
 * What an experiment's metric counts: the touch that exposes a person to an
 * arm, and the touch that converts them. A metric not listed here is one the
 * engine cannot read, and says so rather than guess.
 */
export const METRIC_TOUCHES: Record<string, { exposure: string; conversion: string }> = {
  click_through_rate: { exposure: "impression", conversion: "click" },
  quote_start_rate: { exposure: "visit", conversion: "lead" },
  click_to_bind_rate: { exposure: "click", conversion: "bind" }
};

type Experiment = typeof schema.signalExperiments.$inferSelect;

function variantsOf(exp: Experiment): { key: string; creativeId: string }[] {
  try {
    const parsed = JSON.parse(exp.variantsJson) as { key?: unknown; creativeId?: unknown }[];
    return parsed.filter((v): v is { key: string; creativeId: string } => typeof v.key === "string" && typeof v.creativeId === "string");
  } catch {
    return [];
  }
}

/**
 * Each arm counted from attribution touches on its own creative since the
 * experiment began: touches, not distinct people — the same unit `/track`
 * records, so a restated count cannot drift from what attribution shows.
 */
async function readExperiment(ctx: Ctx, exp: Experiment): Promise<Readout> {
  const touches = METRIC_TOUCHES[exp.metric];
  if (!touches) throw badRequest(`metric ${exp.metric} is not one the experiment engine can count`, { metric: "unsupported" });
  const variants = variantsOf(exp);
  if (!variants.some((v) => v.key === "control")) throw badRequest("an experiment needs a control variant with a creative");
  const t = schema.signalAttributionEvents;
  const rows = await ctx.db
    .select({ creativeId: t.creativeId, touchType: t.touchType, n: sql<number>`count(*)` })
    .from(t)
    .where(
      and(
        eq(t.tenantId, ctx.tenantId),
        gte(t.ts, exp.createdAt),
        inArray(t.creativeId, variants.map((v) => v.creativeId)),
        inArray(t.touchType, [touches.exposure, touches.conversion])
      )
    )
    .groupBy(t.creativeId, t.touchType);
  const count = (creativeId: string, touchType: string) =>
    Number(rows.find((r) => r.creativeId === creativeId && r.touchType === touchType)?.n ?? 0);
  const arms = Object.fromEntries(
    variants.map((v) => {
      const samples = count(v.creativeId, touches.exposure);
      return [v.key, { samples, conversions: Math.min(samples, count(v.creativeId, touches.conversion)) }];
    })
  );
  return readout(arms, exp.minSample ?? 0);
}

export async function experimentReadout(ctx: Ctx, id: string): Promise<Readout> {
  const exp = await one(ctx, schema.signalExperiments, id);
  if (!exp) throw notFound("experiment");
  return readExperiment(ctx, exp);
}

/**
 * Nightly: every running experiment whose answer is now clear is concluded,
 * its readout stored, and `signal.experiment.concluded` announced. One that
 * cannot be read (an unsupported metric, no control) is left running for a
 * person to settle — the sweep never concludes on a guess.
 */
export async function concludeExperiments(ctx: Ctx): Promise<{ concluded: number }> {
  const running = await ctx.db
    .select()
    .from(schema.signalExperiments)
    .where(and(eq(schema.signalExperiments.tenantId, ctx.tenantId), eq(schema.signalExperiments.state, "running")));
  let concluded = 0;
  for (const exp of running) {
    let result: Readout;
    try {
      result = await readExperiment(ctx, exp);
    } catch {
      continue;
    }
    if (result.verdict === "running") continue;
    await ctx.db
      .update(schema.signalExperiments)
      .set({ state: "concluded", resultJson: JSON.stringify(result), concludedAt: ctx.now, updatedAt: ctx.now })
      .where(and(eq(schema.signalExperiments.tenantId, ctx.tenantId), eq(schema.signalExperiments.id, exp.id)));
    await audit(ctx, { action: "signal.experiment.conclude", subjectRef: exp.id, after: result });
    await emit(ctx, {
      module: "signal",
      type: "signal.experiment.concluded",
      subject: exp.id,
      data: { experimentId: exp.id, campaignId: exp.campaignId, verdict: result.verdict, winner: result.winner }
    });
    concluded++;
  }
  return { concluded };
}
