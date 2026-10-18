import { DEFAULT_PACK, promptNouns, type PromptNouns } from "./vocabulary.js";

// CLAUDE.md rule 14 / docs/21 §3, the *knowledge* half. `vocabulary.ts` gives a
// prompt three nouns; this gives it the facts. Everything here is one sentence
// the model may rely on, with where it came from and when it was true — because
// a fact without a source is a rumour and a fact without a date is a trap.
//
// Two rules this file exists to keep:
//
//  1. **Never invent a regulatory claim** (CLAUDE.md guardrails). Every
//     compliance statement below is either this platform's *own* product rule
//     (quiet hours, the frequency cap, disclosure presence — things this code
//     enforces) or a rate that is literally a row in the tenant's own compiled
//     tax rulepack. Nothing here asserts law from memory; where a rate is the
//     tenant's to confirm, the statement says so.
//  2. **Knowledge is context, not evidence.** These facts are attached to a
//     prompt so a model reasons in the right world. They are deliberately NOT
//     added to a call's grounding evidence: a campaign plan may quote a policy's
//     premium because the call gave it that number, and may not quote 5% VAT as
//     though the tenant's data said so. `knowledgeBlock` returns prose for the
//     prompt's context section and never touches `verifyGroundedness`.

/** What kind of knowledge a fact is, so a caller can take a subset. */
/**
 * `shock` is **institutional memory**: a failure this platform has already had, kept so a
 * model reasons with it rather than rediscovering it. Distinct from `method` (how the work
 * is done) because the value is in the mistake, not the procedure.
 *
 * Every entry below is a **recorded** defect with a source in this repository. None is a
 * hypothetical, and none is a paraphrase of a model's recollection — the block is context,
 * so it never has to be citable as evidence, but it still must be true.
 */
export type KnowledgeKind = "market" | "product" | "money" | "compliance" | "method" | "metric" | "shock";

export interface KnowledgeFact {
  /** Stable id, `section.subject.detail` — the key a caller selects by. */
  key: string;
  kind: KnowledgeKind;
  /** One sentence the model may state or reason from. */
  statement: string;
  /** Where this came from: the tenant's own config, this platform's own rule, or a compiled table. */
  source: string;
  /** When it was true, YYYY-MM-DD. */
  asOf: string;
  /** ISO-3166 alpha-2 markets this applies to; empty means everywhere. */
  markets: readonly string[];
}

export interface KnowledgePack {
  key: string;
  /** The pack's own version, so a prompt can cite which world it reasoned in. */
  version: string;
  nouns: PromptNouns;
  facts: readonly KnowledgeFact[];
}

const ASOF = "2026-10-01";

/**
 * The Gulf pack: the world this platform actually ships into. The market and
 * tax statements are read off the tenant's own configuration and the compiled
 * rulepack (`packages/db/src/tax-rulepack.ts`), not from memory; the method and
 * money statements describe how an insurance aggregator works and how this
 * platform does the work, which is what a model needs to write a media plan or
 * a brief that is not generic.
 */
const GULF_FACTS: readonly KnowledgeFact[] = [
  /* ------------------------------------------- the platform's own machinery */
  //
  // Method, groundedness and the controls, each cited to the code that enforces it.
  // A model planning acquisition without these writes a plan for a market that cannot
  // quote, promising automation the approval floor forbids.
  {
    key: "market.tradeable.coverage",
    kind: "market",
    statement:
      "Only the UAE is both licensed and rated, so it is the only market that can quote and bind today. Saudi Arabia and Egypt carry applied tax rates but no regulator on file, so they can price and cannot bind. Qatar, Kuwait, Bahrain, Oman, Jordan and Lebanon have neither a rate nor a licence and refuse by design.",
    source: "operating-model.ts MARKETS (AE regulators ['ae_central_bank','dha']; the other eight status 'ungoverned', regulators []); packages/db/src/tax-rulepack.ts (AE, SA, EG only)",
    asOf: ASOF,
    markets: []
  },
  {
    key: "compliance.authorisation.bind",
    kind: "compliance",
    statement:
      "Binding a policy requires an active authorisation for that market and product line. A placement with none on file, or with a suspended, expired or not-yet-valid one, is refused rather than defaulted, and the authorisation register is never populated with a licence the tenant did not supply.",
    source: "packages/core/src/seed/authorisations.ts; ADR-0125; apps/api/src/routes/axis.ts enforceAuthorisation",
    asOf: ASOF,
    markets: []
  },
  {
    key: "method.grounding.context_vs_evidence",
    kind: "method",
    statement:
      "A prompt carries two different things. Knowledge facts are CONTEXT: prose a model may reason from, never added to the groundedness check, so a knowledge fact cannot be cited as though the tenant's data stated it. Evidence is the tenant's own measured numbers, and every figure in an AI output must appear among them.",
    source: "knowledge.ts:435-438; packages/core/src/narrator-verify.ts:137",
    asOf: ASOF,
    markets: []
  },
  {
    key: "method.probability.derived",
    kind: "method",
    statement:
      "A campaign option's probability is computed from evidence — demand momentum, competitive pressure and existing coverage — and the model's own estimate may only raise it to fifteen points above that base, never invent it. A plan whose reasons cite figures the evidence does not contain falls back to the deterministic plan.",
    source: "packages/model-gateway/src/campaign-plan.ts deriveBaseProbability, clampToDerived",
    asOf: ASOF,
    markets: []
  },
  {
    key: "method.licence.refuses",
    kind: "method",
    statement:
      "A licence line is rendered only when the record holds a legal entity and a licence number for that regulator. Where the entity is not on file the platform emits no line at all rather than naming the brand, because a licence is held by a legal person; and the line is keyed to the product line, so a health-intermediary registration can never appear on a motor creative.",
    source: "operating-model.ts licenceLine, regulatorsForProductLine; packages/core/src/signal-compliance.ts checkLicence",
    asOf: ASOF,
    markets: []
  },
  {
    key: "compliance.disclosure.lanes",
    kind: "compliance",
    statement:
      "A mandatory disclosure that is configured and missing from the copy is a hard block. A product line for which no disclosure has been configured is a soft flag into human review, not a block: the copy is not wrong, the tenant is incomplete. A placeholder is not compliance — an unfilled instruction reads as though the disclosure had been made.",
    source: "packages/core/src/signal-compliance.ts checkDisclosure; ADR-0108",
    asOf: ASOF,
    markets: []
  },
  {
    key: "compliance.autonomy.floor",
    kind: "compliance",
    statement:
      "Sixteen actions can never be auto-approved, whatever a tenant's allowlist says: refund, payout, client-money transfer, partner settlement, success fee, manual journal, opening balance, year-end close, write-off, force close, period reopen, remit, surplus, credit note, claim settlement and escrow release. Marketing actions are not on that floor and a tenant may automate them.",
    source: "packages/core/src/approvals.ts (neverAutoApprove; autoApproveProblem refuses the key)",
    asOf: ASOF,
    markets: []
  },
  {
    key: "money.client_money.segregation",
    kind: "money",
    statement:
      "Client money sits in its own account pair — the client-money asset and its matching liability — and the pair the invariant reads by code is 1010 and 2010. A transfer touching either is a dual-control action that can never be automated.",
    source: "packages/db/src/schema/ledger.ts client_money_pair backfill; packages/core/src/approvals.ts ledger.client_money_transfer",
    asOf: ASOF,
    markets: []
  },
  {
    key: "product.lifecycle.two_kinds",
    kind: "product",
    statement:
      "There are two lifecycles, not one. An insurance policy moves quote, bind, policy, renew. A lending application is decided and disbursed — it is never bound, and its artefact is a facility rather than a policy. The seven insurance lines are the ones the platform can carry.",
    source: "operating-model.ts LIFECYCLES, PRODUCT_LINES, supportedProductLines",
    asOf: ASOF,
    markets: []
  },
  {
    key: "method.creative.formats",
    kind: "method",
    statement:
      "Creative is modelled by kind — ad, landing page, email, social and video script — and each carries the product line whose mandatory disclosure it must show, so a disclosure is matched to the asset rather than to the campaign.",
    source: "packages/db/src/schema/signal.ts:64-67; ADR-0108",
    asOf: ASOF,
    markets: []
  },

  /* ------------------------------------ the client's own published position */
  //
  // Sourced from the client's own About page, retrieved 2026-10-16:
  //   https://yallacompare.com/insurance/egy/en/about-us
  // These are the facts a model cannot infer and must not recall. Distinct from the
  // `market.tradeable.coverage` fact below, which describes what the PLATFORM has been
  // configured with — the two disagree on Egypt, and the disagreement is real.
  {
    key: "market.egypt.regulator",
    kind: "market",
    statement:
      "Egypt has a regulator on the client's own published record: GIG SAE, the group's brokerage, is licensed by the Financial Regulatory Authority (FRA) under registration number 10 for the year 2009, and yallacompare itself is registered with the FRA as a price comparison website under registration number 50348.",
    source: "https://yallacompare.com/insurance/egy/en/about-us (retrieved 2026-10-16)",
    asOf: "2026-10-16",
    markets: ["EG"]
  },
  {
    key: "product.group.parent",
    kind: "product",
    statement:
      "The comparison platform sits inside an underwriting group. Gulf Insurance Group acquired a stake in yallacompare, so the group whose cover appears in the comparison also owns part of the site doing the comparing — which makes commission disclosure a structural question, not a matter of tone.",
    source: "https://gulfinsgroup.com/media/gigs_acquisition_in_yallacompare_-_En_PR_Final.pdf; GIG mark published on https://yallacompare.com/insurance/egy/en/about-us (retrieved 2026-10-16)",
    asOf: "2026-10-16",
    markets: []
  },
  {
    key: "product.origin.banking_first",
    kind: "product",
    statement:
      "The business began as a finance comparison site in 2011 and added insurance because banking and insurance are bought together. That is why the catalogue carries four lending lines alongside the insurance ones, and why a lending application is modelled with its own lifecycle rather than as a policy.",
    source: "https://yallacompare.com/insurance/egy/en/about-us (retrieved 2026-10-16); operating-model.ts PRODUCT_LINES",
    asOf: "2026-10-16",
    markets: []
  },
  {
    key: "product.purchase.instant_issue",
    kind: "product",
    statement:
      "The client's own claim is that a customer can buy online and have the policy issued instantly. Instant issuance is therefore part of the product's promise, and anything that implies a callback before cover exists contradicts what the site already tells buyers.",
    source: "https://yallacompare.com/insurance/egy/en/about-us (retrieved 2026-10-16)",
    asOf: "2026-10-16",
    markets: ["AE", "EG"]
  },

  /* -------------------------------------------------- the measured KPIs */
  //
  // The catalogue is the snapshotter's own compute list, not a wish list — every key here
  // is calculated from the tenant's book each period and lands in north_snapshots, which
  // is also what Aletheia ingests. A model naming a metric outside this set is inventing
  // one.
  {
    key: "metric.catalogue.thirty",
    kind: "metric",
    statement:
      "Thirty metrics are computed from the book each period: volume (policies_issued, active_policies, open_claim_count); conversion (quote_to_bind_rate, quote_hit_rate, panel_response_rate); speed (quote_latency_p95); money (gwp_by_market, net_commission, gross_written_premium, net_written_premium, commission_per_policy); underwriting ratios (loss_ratio, expense_ratio, combined_ratio, reserve_adequacy, outstanding_reserve); acquisition (cac_per_policy, cost_per_lead, cost_per_acquisition, campaign_return_on_spend, whitespace_promotion_rate); operations (avg_handling_time_claims, avg_handling_time_cases, sla_breach_rate, ai_cost_per_case); retention (renewal_retention); channel (broker_channel_share); and autonomy (autopilot_uplift_bps).",
    source: "apps/api/src/engines/north-snapshotter.ts (the compute list); north_snapshots is what ingestAletheia sends to Aletheia",
    asOf: ASOF,
    markets: []
  },
  {
    key: "metric.acquisition.chain",
    kind: "metric",
    statement:
      "Acquisition is a chain, not a number: a quote reaches the panel (panel_response_rate), the panel answers (quote_hit_rate), the quote becomes a policy (quote_to_bind_rate), a lead costs what it costs (cost_per_lead), and the customer is bought for cac_per_policy against campaign_return_on_spend. A campaign judged on clicks alone is judged on the one link in this chain that is not in it.",
    source: "apps/api/src/engines/north-snapshotter.ts; docs/30 SIGNAL",
    asOf: ASOF,
    markets: []
  },
  {
    key: "metric.underwriting.ratios",
    kind: "metric",
    statement:
      "The three underwriting ratios are defined, not estimated: loss_ratio is claims over premium, expense_ratio is cost over premium, and combined_ratio is their sum. A combined ratio under 100 means underwriting made a profit before investment income; over 100 means the book paid out more than it took in.",
    source: "apps/api/src/engines/north-snapshotter.ts (lossRatio, expenseRatio, combinedRatio)",
    asOf: ASOF,
    markets: []
  },
  {
    key: "metric.autonomy.uplift",
    kind: "metric",
    statement:
      "Autonomy is measured, not assumed: autopilot_uplift_bps is the basis-point difference an automated decision makes against the human baseline on the same work. Without a holdout there is no baseline, which is why metric.holdout is in this pack at all.",
    source: "apps/api/src/engines/north-snapshotter.ts autopilotUpliftBps; metric.holdout",
    asOf: ASOF,
    markets: []
  },
  {
    key: "product.models.schema_is_authority",
    kind: "product",
    statement:
      "The data model is the database schema, not a diagram: roughly 170 tables under packages/db/src/schema, every one carrying tenant_id, and every query routed through withTenant. A model reasoning about what the platform stores should read the schema rather than recall a table list.",
    source: "packages/db/src/schema/*.ts; CLAUDE.md rule 1 (tenancy first)",
    asOf: ASOF,
    markets: []
  },

  /* -------------------------------------------------------------- shock */
  //
  // The failures, kept. A model that knows an aggregator earns a commission will still
  // write a licence line that overstates what that licence covers unless it also knows
  // this has happened here before.
  {
    key: "shock.numbers.arabic_indic",
    kind: "shock",
    statement:
      "Two Arabic renewal drafts once carried a premium that did not match their quote: the verification gate compared raw strings, the digits were Arabic-Indic, and it found no numbers to check so it reported clean. Normalisation belongs in the one function every verifier extracts through, never at a call site.",
    source: "packages/core/src/narrator-verify.ts:50-70; recorded at packages/core/src/seed/compliance.ts:965",
    asOf: ASOF,
    markets: []
  },
  {
    key: "shock.verification.silent_pass",
    kind: "shock",
    statement:
      "A gate that answers clean because it could not read the input is worse than no gate, because it reports a verification that never happened.",
    source: "packages/core/src/narrator-verify.ts:50-53",
    asOf: ASOF,
    markets: []
  },
  {
    key: "shock.licence.scope",
    kind: "shock",
    statement:
      "A licence reference is only valid on the product lines its regulator scope covers: a health-intermediary registration shown on a motor product is a regulatory claim the tenant cannot make, and a licence line naming no legal entity reads to a buyer as a truncated placeholder rather than a credential.",
    source: "packages/core/src/operating-model.ts (PRODUCT_LINES[].requiresRegulatorScope, licenceLine); ADR-0125",
    asOf: ASOF,
    markets: []
  },

  /* ------------------------------------------------------------- market */
  {
    key: "market.uae.currency",
    kind: "market",
    statement: "The UAE launch market bills in AED, and money is stored in fils (integer minor units).",
    source: "tenant policy default `currency` (packages/db/src/json.ts)",
    asOf: ASOF,
    markets: ["AE"]
  },
  {
    key: "market.uae.regulator",
    kind: "market",
    statement:
      "Insurance distribution in the UAE is supervised by the Central Bank of the UAE (CBUAE), and the tenant's own compliance rulepack governs what its copy may say.",
    source: "compliance rulepack, market AE (packages/core/src/seed/admin.ts)",
    asOf: ASOF,
    markets: ["AE"]
  },
  {
    key: "market.uae.vat",
    kind: "market",
    statement: "VAT on brokerage and agency services supplied in the UAE is 5%.",
    source: "compiled tax rulepack, AE `commission` 50 000 ppm (packages/db/src/tax-rulepack.ts)",
    asOf: ASOF,
    markets: ["AE"]
  },
  {
    key: "market.uae.languages",
    kind: "market",
    statement:
      "UAE customers are served in Arabic and English; Arabic creative is written natively rather than translated, and Arabic copy is subject to the same claims rules as English.",
    source: "tenant policy default `locales` [en, ar] and the pre-flight's Arabic rules",
    asOf: ASOF,
    markets: ["AE"]
  },
  {
    key: "market.ksa.vat",
    kind: "market",
    statement: "Saudi Arabia levies VAT at 15%, raised from 5% on 1 July 2020 — a restatement of an older period uses the rate that applied then.",
    source: "compiled tax rulepack, SA rows dated to 2020-07-01 (packages/db/src/tax-rulepack.ts)",
    asOf: ASOF,
    markets: ["SA"]
  },
  {
    key: "market.egypt.vat",
    kind: "market",
    statement:
      "Egypt levies VAT at 14%, life cover sits outside the charge, and a table levy applies to general insurance premiums alongside the VAT; the levy's rate is the tenant's to confirm with its own adviser before the first Egyptian invoice.",
    source: "compiled tax rulepack, EG rows, and ADR-0121's explicit caveat",
    asOf: ASOF,
    markets: ["EG"]
  },
  {
    key: "market.sequence",
    kind: "market",
    statement: "The launch market is the UAE in AED; Saudi Arabia and then Egypt follow, and both rulepacks are already loadable data rather than a release.",
    source: "ADR-0121 (market decision, 2026-10-01)",
    asOf: ASOF,
    markets: []
  },

  /* ------------------------------------------------------------ product */
  {
    key: "product.aggregator.model",
    kind: "product",
    statement:
      "A comparison site prices one risk across every insurer on its panel and ranks the results, so the customer sees a market rather than a quote.",
    source: "platform method — the comparative shop (apps/api/src/engines/shop.ts)",
    asOf: ASOF,
    markets: []
  },
  {
    key: "product.lines",
    kind: "product",
    statement:
      "UAE aggregators typically distribute motor, home, travel, health and life cover; the lines actually on sale are the tenant's own catalogue, never assumed.",
    source: "tenant catalogue `dist_offerings`; lines named here are the market's, not the tenant's",
    asOf: ASOF,
    markets: ["AE"]
  },
  {
    key: "product.quote",
    kind: "product",
    statement: "A quote carries a premium, an excess, a benefit schedule and a validity date; a premium alone is not an offer.",
    source: "platform method — `dist_quote_responses` (packages/db/src/schema/dist.ts)",
    asOf: ASOF,
    markets: []
  },
  {
    key: "product.rank",
    kind: "product",
    statement: "Ranking is declared and auditable: no provider pays for position, and any commercial arrangement is disclosed.",
    source: "platform rule — docs/modules/axis.md §2.1, enforced on the comparison screen",
    asOf: ASOF,
    markets: []
  },

  /* -------------------------------------------------------------- money */
  {
    key: "money.commission.split",
    kind: "money",
    statement:
      "The aggregator earns commission from the underwriter: gross commission is receivable from the insurer, the introducing channel's share is payable to that channel, and what remains after tax is the aggregator's net commission.",
    source: "platform model — `dist_commission_entries` and packages/core/src/commission.ts",
    asOf: ASOF,
    markets: []
  },
  {
    key: "money.aggregator.streams",
    kind: "money",
    statement:
      "A comparison business earns on distribution (commission per policy) and increasingly on aggregated market data sold back to insurers, which is why data products carry a k-anonymity floor.",
    source: "platform model — commission accrual plus SCOUT data products",
    asOf: ASOF,
    markets: []
  },
  {
    key: "money.unit-economics",
    kind: "money",
    statement:
      "Acquisition cost is what it costs to win a policy and lifetime value is the commission that policy is expected to earn; the ratio, not the absolute figure, decides where spend moves.",
    source: "platform method — the budget autopilot (apps/api/src/engines/signal-autopilot.ts)",
    asOf: ASOF,
    markets: []
  },
  {
    key: "money.settlement",
    kind: "money",
    statement:
      "Commission moves accrued → invoiced → received → payable → paid, and a clawback reverses an entry without ever mutating the original.",
    source: "platform model — `dist_commission_entries.state` and `reversal_of`",
    asOf: ASOF,
    markets: []
  },

  /* --------------------------------------------------------- compliance */
  {
    key: "compliance.disclosure",
    kind: "compliance",
    statement:
      "A product line's mandatory disclosure is the tenant's own wording and must appear in the copy verbatim; the platform appends it and hard-blocks copy that lacks it.",
    source: "platform rule — ADR-0108, packages/core/src/signal-compliance.ts",
    asOf: ASOF,
    markets: []
  },
  {
    key: "compliance.banned-claims",
    kind: "compliance",
    statement:
      "Never state a guarantee of acceptance, and never make an unqualified market superlative ('cheapest', 'best in the market') without a source for it.",
    source: "platform rule — the pre-flight's built-in checks (packages/core/src/signal-compliance.ts)",
    asOf: ASOF,
    markets: []
  },
  {
    key: "compliance.house-rules",
    kind: "compliance",
    statement:
      "The tenant's brand kit extends the pre-flight with its own required phrases, forbidden words and banned claims; a tenant can add rules but can never switch the built-in ones off.",
    source: "platform rule — `signal_brand_kits` and ADR-0121-era pre-flight",
    asOf: ASOF,
    markets: []
  },
  {
    key: "compliance.quiet-hours",
    kind: "compliance",
    statement: "No outbound marketing contact is sent between 20:00 and 08:00 in the tenant's own time zone.",
    source: "platform floor — packages/core/src/quiet-hours.ts",
    asOf: ASOF,
    markets: []
  },
  {
    key: "compliance.frequency",
    kind: "compliance",
    statement: "A customer receives at most two outbound marketing contacts in any week, across every campaign.",
    source: "platform rule — FREQUENCY_CAP_PER_WEEK (apps/api/src/engines/signal-outreach.ts)",
    asOf: ASOF,
    markets: []
  },
  {
    key: "compliance.consent",
    kind: "compliance",
    statement:
      "Marketing contact requires a marketing consent on file, and the audience's own consent purposes are re-checked at send time rather than at list-build time.",
    source: "platform rule — packages/core/src/signal-compliance.ts and engines/signal-consent.ts",
    asOf: ASOF,
    markets: []
  },
  {
    key: "compliance.advice",
    kind: "compliance",
    statement: "Regulated advice is given by a licensed human; the platform drafts and assembles, and a person advises.",
    source: "compliance rulepack, `advice.regulatedAdviceRequiresLicensedHuman`",
    asOf: ASOF,
    markets: ["AE"]
  },
  {
    key: "compliance.anonymity",
    kind: "compliance",
    statement:
      "Any aggregated market figure is published only above a k-anonymity floor; a cell below it is withheld entirely rather than shown thin or zeroed.",
    source: "platform rule — packages/core/src/k-anonymity.ts",
    asOf: ASOF,
    markets: []
  },
  {
    key: "compliance.outreach-first-contact",
    kind: "compliance",
    statement:
      "A first-contact message is a draft: it passes grounding, the pre-flight, the consent gate and an approval before it is sent, and nothing is auto-sent outside the tenant's autonomy policy.",
    source: "platform rule — ADR-0091 and engines/signal-outreach.ts",
    asOf: ASOF,
    markets: []
  },

  /* ------------------------------------------------------------ method */
  {
    key: "method.media-plan",
    kind: "method",
    statement:
      "A media plan is a choice: this audience, these channels, this budget, at a stated chance of working, for reasons a human can argue with. The thing approved is the choice, not the copy.",
    source: "platform method — docs/modules/signal.md §2.1 and the campaign plan prompt",
    asOf: ASOF,
    markets: []
  },
  {
    key: "method.creative",
    kind: "method",
    statement:
      "Write variants against a chosen angle and a specific audience, never against a bare category noun; a variant that could be posted by any competitor is not a variant.",
    source: "platform method — the creative brief and the campaign plan's chosen option",
    asOf: ASOF,
    markets: []
  },
  {
    key: "method.attribution",
    kind: "method",
    statement:
      "Attribution reports a range and never false precision: a channel's contribution is bounded by the evidence, and the honest answer is often 'between these two numbers'.",
    source: "platform method — apps/api/src/engines/signal-attribution.ts",
    asOf: ASOF,
    markets: []
  },
  {
    key: "method.experiment",
    kind: "method",
    statement:
      "A test needs a hypothesis, one metric, a stopping rule and a recorded conclusion; nothing wins by eyeball, and a test that cannot conclude is a cost with no answer.",
    source: "platform method — docs/modules/signal.md §2.5 and engines/signal-experiment.ts",
    asOf: ASOF,
    markets: []
  },
  {
    key: "method.aeo",
    kind: "method",
    statement:
      "Answer-engine visibility is measured by sampling what assistants actually answer for a target query and whether they cite us — not by how many pages were published.",
    source: "platform method — engines/signal-aeo-monitor.ts and J-M3",
    asOf: ASOF,
    markets: []
  },
  {
    key: "method.renewal",
    kind: "method",
    statement:
      "A renewal is a retention event before it is a marketing one: the platform scores churn risk, and only a renewal genuinely at risk becomes a prospect for outreach.",
    source: "platform method — ADR-0091 and engines/signal-prospects.ts",
    asOf: ASOF,
    markets: []
  },
  {
    key: "method.publish",
    kind: "method",
    statement:
      "Publishing places an ad on the platform's account paused; a human turns it on where the money is spent. The platform creates the object, it does not start the spend.",
    source: "platform method — engines/signal-publish.ts",
    asOf: ASOF,
    markets: []
  },

  /* ----------------------------------------------------------- metrics */
  {
    key: "metric.cac",
    kind: "metric",
    statement: "Acquisition cost is media spend divided by the policies it won, and is reported as a range rather than a point.",
    source: "platform method — engines/signal-attribution.ts `acquisitionCostRange`",
    asOf: ASOF,
    markets: []
  },
  {
    key: "metric.win-rate",
    kind: "metric",
    statement: "An insurer's win rate is the share of quotes it won on a given line and period, weighted by volume rather than averaged per row.",
    source: "platform method — `scout_panel_bench.win_rate`",
    asOf: ASOF,
    markets: []
  },
  {
    key: "metric.price-index",
    kind: "metric",
    statement: "A price index is basis points against the market, where 10 000 is parity, so 10 400 reads as 4% above market.",
    source: "platform method — `scout_panel_bench.our_price_idx`",
    asOf: ASOF,
    markets: []
  },
  {
    key: "metric.citation-share",
    kind: "metric",
    statement:
      "Citation share is the proportion of sampled queries where an assistant cited us, counted per query and per assistant; a week nobody sampled is not a week of zero citations.",
    source: "platform method — engines/signal-aeo-monitor.ts `aeoWeeks`",
    asOf: ASOF,
    markets: []
  },
  {
    key: "metric.holdout",
    kind: "metric",
    statement: "Autopilot uplift is measured against a frozen-budget holdout, so 'the autopilot helped' is a comparison rather than a claim.",
    source: "platform method — packages/core/src/signal-holdout.ts",
    asOf: ASOF,
    markets: []
  }
];

/**
 * The default pack: the method and platform rules that hold anywhere, without a
 * market's rates. A tenant on an unregistered pack reasons with this rather than
 * with nothing.
 */
const GENERIC_FACTS: readonly KnowledgeFact[] = GULF_FACTS.filter(
  (f) => f.markets.length === 0 || f.key.startsWith("compliance.") || f.key.startsWith("method.")
);

export const KNOWLEDGE_PACKS: ReadonlyMap<string, KnowledgePack> = new Map<string, KnowledgePack>([
  [
    DEFAULT_PACK,
    { key: DEFAULT_PACK, version: ASOF, nouns: promptNouns(DEFAULT_PACK), facts: GENERIC_FACTS }
  ],
  [
    "insurance-gulf",
    { key: "insurance-gulf", version: ASOF, nouns: promptNouns("insurance-gulf"), facts: GULF_FACTS }
  ]
]);

/**
 * The pack a prompt reasons in. An unknown or missing key degrades to the
 * default, the same posture `promptNouns` takes and for the same reason: a
 * prompt with no world in it writes generic copy, and generic is the failure.
 */
export function knowledgePack(pack: string | undefined): KnowledgePack {
  return KNOWLEDGE_PACKS.get(pack ?? DEFAULT_PACK) ?? KNOWLEDGE_PACKS.get(DEFAULT_PACK)!;
}

/** The facts of a pack, optionally narrowed to markets and/or kinds. */
export function knowledgeFacts(
  pack: string | undefined,
  filter: { markets?: readonly string[]; kinds?: readonly KnowledgeKind[] } = {}
): readonly KnowledgeFact[] {
  const all = knowledgePack(pack).facts;
  return all.filter((f) => {
    if (filter.kinds && !filter.kinds.includes(f.kind)) return false;
    // A market-scoped fact is in scope when the caller did not narrow at all, or
    // named that market. A fact scoped to nowhere always applies.
    if (!filter.markets || f.markets.length === 0) return true;
    return f.markets.some((m) => filter.markets!.includes(m));
  });
}

/** How many facts a prompt block may carry. A block is context, not a corpus:
 *  an unbounded one would spend the call's budget on encyclopaedia. */
export const KNOWLEDGE_BLOCK_MAX = 24;

/**
 * The block a prompt carries, rendered deterministically (facts sorted by key,
 * so the same pack produces byte-identical context and an eval can be diffed).
 *
 * Deliberately *not* a list of numbers a caller's evidence could be confused
 * with: the block is prose for the prompt's context section, and nothing here
 * is added to `verifyGroundedness`, so a model cannot cite a knowledge fact as
 * though the tenant's own data had stated it.
 */
export function knowledgeBlock(
  pack: string | undefined,
  filter: { markets?: readonly string[]; kinds?: readonly KnowledgeKind[]; max?: number } = {}
): string {
  const facts = knowledgeFacts(pack, filter)
    .slice()
    .sort((a, b) => a.key.localeCompare(b.key))
    .slice(0, filter.max ?? KNOWLEDGE_BLOCK_MAX);
  if (!facts.length) return "";
  const lines = facts.map((f) => `- ${f.statement}`);
  return [
    `What you know about this business (pack ${knowledgePack(pack).key}, ${knowledgePack(pack).version}).`,
    "These are context, not this call's data: never present one as a figure from the evidence you were given.",
    ...lines
  ].join("\n");
}
