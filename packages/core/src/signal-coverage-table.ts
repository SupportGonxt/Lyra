/**
 * The coverage table — the one creative structure the panel actually rewarded.
 *
 * ## Why this is deterministic and not a model call
 *
 * Twelve simulated runs settled the strategy question: coverage clarity beat price ranking
 * (mean 44 vs 36, click intent 33 vs 14, buy intent 22 vs 10), while "lead with the
 * underwriting" lost and disclosure raised honesty 37->50. Every objection across every run
 * was the missing price, which compliance correctly forbids inventing.
 *
 * So the winning asset is a table of **what is and is not covered**. A model must never
 * write that table: it is the exact place where a plausible sentence becomes a regulated
 * claim about a policy. This renders from supplied, sourced rows and refuses when a row has
 * no source — the same discipline as the licence line, applied to coverage.
 *
 * ## The refusal
 *
 * A coverage row with no `source` is a draft. `coverageTable` returns `ok: false` and names
 * the offending rows rather than rendering a table with an unexplained line, because an
 * unsourced coverage claim is precisely the thing a buyer would rely on.
 */

/** One line of the table. `included: false` renders as an exclusion, which is the point. */
export interface CoverageRow {
  /** The customer-facing label, e.g. "Own damage" / "Third-party fire and theft". */
  label: string;
  included: boolean;
  /**
   * Where this term comes from — the wording clause, the schedule, the regulator's
   * publication. Required: a row without it is refused.
   */
  source: string;
}

export interface CoverageTableInput {
  productLine: string;
  locale: "en" | "ar";
  rows: readonly CoverageRow[];
  /** Optional one-line framing that is NOT a claim — e.g. "Cover as written in your schedule." */
  caption?: string;
}

export interface CoverageTableResult {
  ok: boolean;
  /** Rows that carry no source. Empty when ok. */
  unsourced: string[];
  /** The rendered table, null when refused. */
  rendered: RenderedCoverage | null;
}

export interface RenderedCoverage {
  productLine: string;
  locale: "en" | "ar";
  included: { label: string; source: string }[];
  excluded: { label: string; source: string }[];
  caption: string | null;
  /**
   * Plain-text form for a text-only creative. Exclusions are listed, never omitted: a table
   * that shows only what is covered is a half-truth even when every row is true.
   */
  text: string;
}

const COPY = {
  en: { included: "What is covered", excluded: "What is not covered", none: "Nothing listed" },
  ar: { included: "ما تشمله الوثيقة", excluded: "ما لا تشمله الوثيقة", none: "لا يوجد بند" }
} as const;

/**
 * Render a coverage table, or refuse.
 *
 * Refusal is all-or-nothing on purpose. A table that renders its sourced rows and silently
 * drops an unsourced one shows a customer a policy that looks narrower (or wider) than the
 * wording, and nobody downstream can tell which row went missing.
 */
export function coverageTable(input: CoverageTableInput): CoverageTableResult {
  const unsourced = input.rows.filter((r) => r.source.trim() === "").map((r) => r.label);
  if (input.rows.length === 0) {
    // An empty table is not a table. Rendering one would present "nothing is covered" as a
    // finding when the truth is that nothing has been supplied.
    return { ok: false, unsourced: [], rendered: null };
  }
  if (unsourced.length > 0) {
    return { ok: false, unsourced, rendered: null };
  }

  const copy = COPY[input.locale];
  const included = input.rows.filter((r) => r.included).map((r) => ({ label: r.label, source: r.source }));
  const excluded = input.rows.filter((r) => !r.included).map((r) => ({ label: r.label, source: r.source }));

  const lines: string[] = [];
  if (input.caption) lines.push(input.caption);
  lines.push(copy.included + ":");
  for (const r of included) lines.push(`- ${r.label}`);
  if (included.length === 0) lines.push(`- ${copy.none}`);
  lines.push(copy.excluded + ":");
  for (const r of excluded) lines.push(`- ${r.label}`);
  if (excluded.length === 0) lines.push(`- ${copy.none}`);

  return {
    ok: true,
    unsourced: [],
    rendered: {
      productLine: input.productLine,
      locale: input.locale,
      included,
      excluded,
      caption: input.caption ?? null,
      text: lines.join("\n")
    }
  };
}
