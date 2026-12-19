// docs/15 §4 ambient-AI inspectability gate for NORTH briefings (CLAUDE.md
// rule 11): every number a briefing states must trace back to the snapshot it
// was generated from. Pure and DB-free like momentum.ts/whitespace.ts so both
// apps/api's narrator engine and this package's own eval harness
// (packages/model-gateway/evals/north) score the identical function.

export type Unit = "count" | "money" | "percent" | "ratio" | "duration_ms";

export interface SnapshotMetric {
  metricKey: string;
  name: string;
  unit: Unit;
  currency: string | null;
  grain: "day" | "month";
  period: string;
  value: number;
  previousPeriod: string | null;
  previousValue: number | null;
  /** (value - previous) / previous, in basis points. Null with no comparable prior period. */
  deltaBps: number | null;
}

export interface BriefingSnapshot {
  tenantId: string;
  /** The briefing's own date (YYYY-MM-DD) — not necessarily a reported period itself. */
  date: string;
  metrics: SnapshotMetric[];
}

/** A metric's value in the units a sentence would actually use — minor units and
 *  basis points are the storage format, never the prose format. */
export function displayValue(m: Pick<SnapshotMetric, "unit" | "value">): number {
  switch (m.unit) {
    case "percent":
    case "ratio":
      return m.value / 100; // bps -> percent
    case "money":
      return m.value / 100; // minor -> major currency unit
    default:
      return m.value; // count, duration_ms
  }
}

const NUMBER_RE = /\d[\d,]*(?:\.\d+)?/g;

/**
 * The same digits, written the way half this product's locales write them.
 *
 * docs/27 F46. `NUMBER_RE` is ASCII, so an Arabic briefing numbered in
 * Arabic-Indic digits contains no numbers as far as the verifier is concerned,
 * `mismatches` comes back empty and `verifyNumericClaims` returns ok for any
 * fabrication at all. A gate that answers "clean" because it could not read the
 * sentence is worse than no gate: it reports a verification that never happened.
 * So normalisation belongs here, at the one function both verifiers extract
 * through, and not at any call site.
 *
 * Four groups, each a real thing an `ar-*` renderer emits:
 *   U+0660-0669  Arabic-Indic digits          — `Intl.NumberFormat("ar-SA")`
 *   U+06F0-06F9  Extended Arabic-Indic digits — fa/ur, ahead of docs/16 H11
 *   U+066B       Arabic decimal separator ٫   — becomes "."
 *   U+066C       Arabic thousands separator ٬ — becomes "," so the existing
 *                grouping branch of NUMBER_RE strips it unchanged
 * plus the bidi controls (U+200E/200F/061C, the isolates U+2066-2069) that
 * `Intl` interleaves with Arabic currency and percent output — left in place
 * they split one number into two, each of which then matches nothing.
 */
export function normalizeDigits(text: string): string {
  return text
    .replace(/[‎‏؜⁦-⁩]/g, "")
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/٫/g, ".")
    .replace(/٬/g, ",");
}

/** Every bare number in the text — a straightforward regex, not a claim parser. */
export function extractNumbers(text: string): number[] {
  return [...normalizeDigits(text).matchAll(NUMBER_RE)]
    .map((m) => Number(m[0].replace(/,/g, "")))
    .filter((n) => Number.isFinite(n));
}

function acceptablePool(snapshot: BriefingSnapshot): number[] {
  const pool: number[] = [];
  const push = (v: number | null): void => {
    if (v === null || !Number.isFinite(v)) return;
    pool.push(v, Math.round(v), Math.round(v * 10) / 10);
  };
  for (const m of snapshot.metrics) {
    push(displayValue(m));
    if (m.previousValue !== null) push(displayValue({ unit: m.unit, value: m.previousValue }));
    if (m.deltaBps !== null) push(Math.abs(m.deltaBps) / 100);
  }
  // A date mentioned in prose ("...for 2026-01-05...") is not a numeric claim.
  for (const period of [snapshot.date, ...snapshot.metrics.map((m) => m.period), ...snapshot.metrics.map((m) => m.previousPeriod)]) {
    if (!period) continue;
    for (const part of period.split("-")) {
      const n = Number(part);
      if (Number.isFinite(n)) pool.push(n);
    }
  }
  return pool;
}

function nearAny(claim: number, pool: number[]): boolean {
  const tolerance = Math.max(0.06, Math.abs(claim) * 0.001);
  return pool.some((p) => Math.abs(p - claim) <= tolerance);
}

export interface VerificationResult {
  ok: boolean;
  /** Numbers found in the text with no matching snapshot value, within tolerance. */
  mismatches: number[];
}

/**
 * The ambient-AI-grammar inspectability gate (CLAUDE.md rule 11): every number
 * the model wrote must trace back to the snapshot it was given. Runs after
 * generation, never blocks generation itself — see narrator.ts's generateBriefing.
 */
export function verifyNumericClaims(text: string, snapshot: BriefingSnapshot): VerificationResult {
  const pool = acceptablePool(snapshot);
  const mismatches = extractNumbers(text).filter((n) => !nearAny(n, pool));
  return { ok: mismatches.length === 0, mismatches };
}

export interface GroundednessResult {
  ok: boolean;
  mismatches: number[];
}

/**
 * Same inspectability gate as verifyNumericClaims, generalized to plain
 * context lines instead of a BriefingSnapshot: the AXIS case copilot has
 * no snapshot, only the case/document/task facts assembled into prose.
 */
export function verifyGroundedness(text: string, contextLines: string[]): GroundednessResult {
  const pool = extractNumbers(contextLines.join("\n"));
  const mismatches = extractNumbers(text).filter((n) => !nearAny(n, pool));
  return { ok: mismatches.length === 0, mismatches };
}

/**
 * `verifyGroundedness` with the one failure it cannot see, made explicit.
 *
 * **An empty evidence list is not a pass.** `verifyGroundedness(text, [])` extracts numbers
 * from the text, finds nothing to compare them against, and returns `ok: true` for any text
 * that happens to contain no digits — and `ok: false` for any that does. So a call site that
 * forgets its evidence gets a gate that:
 *
 *   - passes prose outright, and
 *   - fails every figure,
 *
 * which reads as "verified" on exactly the outputs most likely to be fabricated. That is
 * the failure `narrator-verify.ts:50-53` was written about, one layer up: *a gate that
 * answers clean because it could not read the sentence reports a verification that never
 * happened.*
 *
 * Aletheia integration is 15 engines, and each one needs its own evidence. This wrapper
 * exists so that wiring one without evidence **fails loudly** instead of quietly passing,
 * which is the only reason it is safe to add them one at a time.
 *
 * `policy` is the caller's answer to "what happens when this cannot be verified":
 *   "refuse" — the output is withheld (orbit drafts, reserves, fraud scores)
 *   "flag"   — the output stands and a human is told (advisory surfaces)
 */
export type GroundednessPolicy = "refuse" | "flag";

export interface GroundednessVerdict extends GroundednessResult {
  /** Why a verdict could not be reached, or null when it was. */
  reason: "no_evidence" | "ungrounded" | null;
  /** What the caller should do. "refuse" and "flag" both mean the output is not clean. */
  action: "accept" | GroundednessPolicy;
}

export function requireGrounded(
  text: string,
  contextLines: readonly string[],
  policy: GroundednessPolicy
): GroundednessVerdict {
  if (contextLines.length === 0 || contextLines.every((l) => l.trim() === "")) {
    // Not a pass. A verifier with nothing to verify against has not verified anything.
    return { ok: false, mismatches: [], reason: "no_evidence", action: policy };
  }
  const result = verifyGroundedness(text, [...contextLines]);
  return result.ok
    ? { ...result, reason: null, action: "accept" }
    : { ...result, reason: "ungrounded", action: policy };
}

/**
 * ADR-0118. The grounded counterpart to `verifyNumericClaims`: when a
 * deterministic provider (Aletheia) assembles an answer from provenanced facts
 * instead of sampling prose, the verification moves from "every number matches
 * the snapshot" to "every number is one of the facts the engine assembled" — a
 * fact the engine returned with a source is the evidence, not a regex guess.
 *
 * A grounded answer whose engine could not complete (`ood` or `insufficient`)
 * is not a verifiable answer: it fails closed, so the caller keeps it as a
 * draft rather than a reviewable brief.
 *
 * `fact.value` is assumed to be in the same display units the answer phrases
 * (major currency / percent) — the adapter and Aletheia's fact graph share the
 * answer's wording, so the pool and the prose agree.
 */
export interface GroundedFactValue {
  value: unknown;
  source: string;
}

export interface GroundingClaims {
  state: "complete" | "partial" | "insufficient";
  ood: boolean;
  facts: GroundedFactValue[];
}

export function verifyGroundedClaims(text: string, grounding: GroundingClaims): GroundednessResult {
  if (grounding.ood || grounding.state === "insufficient") {
    // Refuse-to-guess: nothing the engine wrote is accepted, so every number in
    // the prose (there should be none) is a mismatch.
    return { ok: false, mismatches: extractNumbers(text) };
  }
  const pool: number[] = [];
  for (const f of grounding.facts) {
    const v = Number(f.value);
    if (Number.isFinite(v)) pool.push(v, Math.round(v), Math.round(v * 10) / 10);
  }
  const mismatches = extractNumbers(text).filter((n) => !nearAny(n, pool));
  return { ok: mismatches.length === 0, mismatches };
}

/**
 * The figures in a piece of published copy that a regulator would call a claim.
 *
 * `verifyGroundedness` compares *every* number, which is right for a narrative assembled from a
 * snapshot and wrong for an advertisement. "3 easy steps" and a list index are not claims, and a
 * gate that blocks them is a gate the copywriter learns to route around. What is regulated is a
 * **price**, a **percentage** and an **amount**: "save 40%", "AED 1,200", "0% interest".
 *
 * So this extracts only those — a percentage, a currency-prefixed amount, or a thousands-scale
 * figure — normalised to digits so `1,200` and `1200` compare equal. Everything else is prose.
 */
export function materialFigures(text: string): string[] {
  // One linear pass: after the first digit everything is optional, so no branch can fail late
  // inside a long digit run. The previous alternation required '%' (or a separate
  // thousands-scale branch) deep in the pattern, which made the percent branch give back
  // character-by-character at every start position of a run — a polynomial-backtracking path
  // on uncontrolled copy (CodeQL js/polynomial-redos, high). The claim decision that branch
  // used to make inside the regex — "carries %, is currency-prefixed, or is thousands-scale" —
  // is made in the filter below; the accepted language is unchanged for every real figure
  // shape, pinned by the equivalence corpus in narrator-verify.test.ts. NUMBER_RE above has
  // always used this linear shape.
  const pattern =
    /(?:(?:AED|SAR|EGP|USD|GBP|EUR|QAR|KWD|BHD|OMR|JOD)\s*\d[\d,]*(?:\.\d+)?|[$£€]\s*\d[\d,]*(?:\.\d+)?|\d[\d,]*(?:\.\d+)?(?:\s*%)?)/gi;
  // The `%` is kept: 40 and 40% are different claims, and folding them together would let a
  // discount borrow a count's figure.
  return (text.match(pattern) ?? [])
    .filter((raw) => {
      if (raw.endsWith("%")) return true; // a percentage is always a claim
      if (!/^\d/.test(raw)) return true; // currency- or symbol-prefixed amount
      return (raw.split(".", 1)[0] ?? "").length >= 4; // thousands-scale: \d + {3,} of [\d,]
    })
    .map((raw) =>
      raw
        .replace(/[^\d.,%]/g, "")
        .replace(/,/g, "")
        .replace(/\.$/, "")
    );
}

/**
 * `verifyMaterialClaims` — every percentage or amount in published copy has to be one the
 * evidence supplied.
 *
 * Distinct from `requireGrounded` on purpose, and used where copy is *authored* rather than
 * assembled: an ad's numbers are the regulated part, and checking them against the brief is the
 * difference between "the model wrote a promotion" and "the model invented one".
 *
 * An empty evidence list fails — same rule as `requireGrounded`, for the same reason: a checker
 * with nothing to check against has not checked anything.
 */
export function verifyMaterialClaims(
  text: string,
  contextLines: readonly string[]
): { ok: boolean; mismatches: string[] } {
  const evidence = contextLines.length === 0 || contextLines.every((l) => l.trim() === "") ? null : contextLines;
  if (evidence === null) return { ok: false, mismatches: materialFigures(text) };
  const known = new Set(materialFigures(evidence.join("\n")));
  const mismatches = materialFigures(text).filter((n) => !known.has(n));
  return { ok: mismatches.length === 0, mismatches };
}
