import { and, eq } from "drizzle-orm";
import { readout, type Readout } from "./signal-experiment.js";
import { schema } from "@lyra/db";
import { audit, emit, type Ctx } from "@lyra/core";

// The validation half of the SCOUT loop (docs/modules/scout.md §2.2/§2.5).
// The promote half existed — a whitespace goes `validating` and a SIGNAL
// campaign is drafted from its brief (scout-promote.ts) — but nothing ever
// came back: an experiment could conclude and the whitespace stayed
// `validating` forever, so the radar could not say which gaps live data had
// actually confirmed. This engine is the return path.
//
//   whitespace (candidate → validating → promote) → experiment runs →
//   experiment concludes → THIS stamps validated/parked + emits
//   scout.whitespace.validated → the radar shows the proof.
//
// The verdict comes from the experiment's own resultsJson, never from a
// human re-judging: the sequential-test math already decided (docs/modules/
// scout.md §2.5 "nothing wins by eyeball"), and this engine only carries
// that decision to the row it belongs to.

export interface ExperimentResults {
  /** The pre-declared metric's observed lift in basis points; negative = underperformed. */
  liftBps?: number;
  /** The analyst's claim that the test crossed its threshold. A claim, not evidence. */
  significant?: boolean;
  /** Free-form detail from the analyst — carried through to the audit row. */
  summary?: string;
  /**
   * The arms the lift was measured on, when they were recorded.
   *
   * With these the verdict is **computed** from the counts by the experiment engine — the same
   * Bonferroni-corrected, validity-checked readout a running experiment gets — and the
   * analyst's `significant` boolean is ignored. Without them there is nothing to check, and a
   * `significant: true` typed into a form becomes a "validated" badge on a gap a buyer is
   * asked to fund.
   */
  control?: { samples: number; conversions: number };
  variant?: { samples: number; conversions: number };
  /** How many variants were tested against control, when more than one. Defaults to 1. */
  variantsTested?: number;
}

/** A concluded experiment's verdict for its whitespace. */
export type Verdict = "validated" | "parked";

/**
 * Decide a whitespace's fate from experiment results. Pure: the same results
 * always give the same verdict, which is what makes the loop auditable.
 *
 * Validated requires BOTH a significant result AND non-negative lift — a
 * statistically confident failure validates nothing. Anything else parks the
 * whitespace: "not pursuing this" is SCOUT's terminal state, and an
 * inconclusive experiment is exactly that decision made with evidence.
 */
export function verdictOf(results: ExperimentResults | null): Verdict {
  return verifiedVerdict(results).verdict;
}

/** How much the verdict rests on. */
export type VerdictBasis = "measured" | "self_reported" | "absent";

export interface VerifiedVerdict {
  readonly verdict: Verdict;
  readonly basis: VerdictBasis;
  /** Why, in a sentence, for the audit row. */
  readonly reason: string;
  /** The recomputed readout when there were counts to recompute from. */
  readonly readout: Readout | null;
}

/**
 * The verdict, with the evidence it stands on named.
 *
 * Two paths, and only one of them is evidence:
 *
 *  - **measured** — the results carry the arms, so the readout is recomputed here by the
 *    experiment engine (multiple-comparison correction, approximation validity, min sample).
 *    The analyst's own `significant` boolean is ignored: a number that can be checked is
 *    checked, and a disagreement resolves in favour of the counts.
 *  - **self-reported** — no arms recorded. A boolean typed into a form is not a finding, so
 *    the gap parks. This is the fail-closed direction, and it is deliberate: "validated" is
 *    the badge the radar shows a buyer, and it must cost something to earn.
 *  - **absent** — no results at all.
 */
export function verifiedVerdict(results: ExperimentResults | null): VerifiedVerdict {
  if (!results) return { verdict: "parked", basis: "absent", reason: "the experiment recorded no results", readout: null };

  const { control, variant } = results;
  if (!control || !variant) {
    return {
      verdict: "parked",
      basis: "self_reported",
      reason: "no arm counts were recorded, so the significance claim cannot be checked",
      readout: null
    };
  }

  const variantsTested = Math.max(1, results.variantsTested ?? 1);
  const arms: Record<string, { samples: number; conversions: number }> = { control, variant };
  // Additional variants cannot be reconstructed from a single pair, but the comparison count
  // still drives the correction — understating it would loosen the threshold.
  const computed = readout(arms, 0);
  const corrected = readout(arms, 0, { alpha: 0.05 / variantsTested });

  if (corrected.invalid.length > 0) {
    return {
      verdict: "parked",
      basis: "measured",
      reason: `the counts cannot carry a verdict: ${corrected.invalid.join("; ")}`,
      readout: corrected
    };
  }
  if (corrected.verdict === "won") {
    return { verdict: "validated", basis: "measured", reason: "the recomputed readout separates", readout: corrected };
  }
  return {
    verdict: "parked",
    basis: "measured",
    reason: `the recomputed readout is ${corrected.verdict} (${computed.verdict} uncorrected)`,
    readout: corrected
  };
}

interface ExperimentRow {
  id: string;
  whitespaceId: string;
  state: string;
  resultsJson: string | null;
}

/**
 * Called when a scout experiment lands on `concluded` (from the CRUD
 * afterWrite hook). Stamps the parent whitespace with the verdict, emits
 * `scout.whitespace.validated` (the event NORTH and the radar read), and
 * audits the whole chain: experiment → results → verdict → whitespace.
 *
 * Idempotent by construction: re-concluding the same experiment re-stamps
 * the same verdict, and a whitespace already terminal (`validated`/`parked`)
 * is left alone — a second experiment does not reopen a decided gap.
 */
export async function onExperimentConcluded(ctx: Ctx, experiment: ExperimentRow): Promise<boolean> {
  if (experiment.state !== "concluded") return false;

  let results: ExperimentResults | null = null;
  if (experiment.resultsJson) {
    try {
      results = JSON.parse(experiment.resultsJson) as ExperimentResults;
    } catch {
      results = null; // malformed results park the gap — fail closed
    }
  }
  const verified = verifiedVerdict(results);
  const verdict = verified.verdict;

  const [whitespace] = await ctx.db
    .select()
    .from(schema.scoutWhitespaces)
    .where(and(eq(schema.scoutWhitespaces.tenantId, ctx.tenantId), eq(schema.scoutWhitespaces.id, experiment.whitespaceId)))
    .limit(1);
  if (!whitespace) return false;

  // Terminal stays terminal: a gap the business already parked or validated
  // is not reopened because another experiment later concluded against it.
  if (whitespace.status === "validated" || whitespace.status === "parked") return false;

  await ctx.db
    .update(schema.scoutWhitespaces)
    .set({ status: verdict, updatedAt: ctx.now })
    .where(eq(schema.scoutWhitespaces.id, whitespace.id));

  await emit(ctx, {
    module: "scout",
    type: "scout.whitespace.validated",
    subject: whitespace.id,
    data: {
      whitespaceId: whitespace.id,
      experimentId: experiment.id,
      verdict,
      liftBps: results?.liftBps ?? null,
      significant: results?.significant ?? false,
      // Whether the badge rests on counts or on a typed boolean. A consumer that funds on
      // `validated` needs to know which it was.
      basis: verified.basis
    }
  });
  await audit(ctx, {
    action: "scout.whitespace.verdict",
    subjectRef: `whitespaces:${whitespace.id}`,
    before: { status: whitespace.status },
    after: {
      status: verdict,
      experimentId: experiment.id,
      basis: verified.basis,
      reason: verified.reason,
      results: results ?? null
    }
  });
  return true;
}
