import { sqliteTable, text, integer, index, uniqueIndex } from "drizzle-orm/sqlite-core";

// docs/03 §SIGNAL — marketing. Autonomy actions here are ledgered and undoable (docs/15 §4).

export const audiences = sqliteTable(
  "signal_audiences",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    definitionJson: text("definition_json").notNull(), // rule tree over the spine, consent-aware
    sizeCached: integer("size_cached"),
    refreshPolicy: text("refresh_policy").notNull().default("daily"), // manual|hourly|daily
    lastRefreshedAt: integer("last_refreshed_at"),
    consentPurposes: text("consent_purposes").notNull().default("marketing"),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull()
  },
  (t) => [index("signal_audiences_tenant_idx").on(t.tenantId, t.name)]
);

export const campaigns = sqliteTable(
  "signal_campaigns",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    objective: text("objective").notNull(), // acq|renewal|xsell
    audienceId: text("audience_id"),
    channelsJson: text("channels_json").notNull(),
    budgetJson: text("budget_json").notNull(),
    state: text("state").notNull().default("draft"), // draft|review|scheduled|live|paused|ended
    guardrailChecksJson: text("guardrail_checks_json"),
    // The AI campaign plan behind this campaign: the planner's notes, three
    // ranked options with a probability of success and the reasons for it, and
    // which one the copy was written against. Nullable — a campaign a human
    // typed straight in never had a plan, and that is not a defect.
    planJson: text("plan_json"),
    autonomyLevel: text("autonomy_level").notNull().default("act_with_approval"),
    // docs/17 SIG-046, ADR-0110: the frozen-budget holdout. The autopilot never
    // evaluates or moves a holdout campaign; its CAC is the baseline
    // `autopilot_uplift_bps` measures the acted-on campaigns against.
    holdout: integer("holdout", { mode: "boolean" }).notNull().default(false),
    startAt: integer("start_at"),
    endAt: integer("end_at"),
    ownerRef: text("owner_ref").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at")
  },
  (t) => [
    index("signal_campaigns_tenant_idx").on(t.tenantId, t.state, t.startAt),
    index("signal_campaigns_owner_idx").on(t.tenantId, t.ownerRef)
  ]
);

export const creatives = sqliteTable(
  "signal_creatives",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    campaignId: text("campaign_id"),
    kind: text("kind").notNull(), // ad|lp|email|social|video_script
    locale: text("locale").notNull().default("en"),
    /** ADR-0108: which product line's mandatory disclosure this copy must carry.
     *  Null = unscoped, soft-flagged once the tenant configures any disclosure. */
    productLine: text("product_line"),
    contentRef: text("content_ref").notNull(), // R2 key or inline file id
    variantGroup: text("variant_group"),
    complianceStatus: text("compliance_status").notNull().default("pending"), // pending|passed|flagged|blocked
    complianceNotesJson: text("compliance_notes_json"),
    performanceJson: text("performance_json"),
    generatedBy: text("generated_by").notNull().default("human"), // human|ai
    aiAuditId: text("ai_audit_id"),
    /** DesignJson: the studio layout and canvas edits (ST2). Null = the default layout. */
    designJson: text("design_json"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull()
  },
  (t) => [
    index("signal_creatives_tenant_idx").on(t.tenantId, t.campaignId, t.locale),
    index("signal_creatives_compliance_idx").on(t.tenantId, t.complianceStatus)
  ]
);

export const experiments = sqliteTable(
  "signal_experiments",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    campaignId: text("campaign_id"),
    hypothesis: text("hypothesis").notNull(),
    variantsJson: text("variants_json").notNull(),
    metric: text("metric").notNull(),
    minSample: integer("min_sample"),
    state: text("state").notNull().default("draft"), // draft|running|concluded|abandoned
    resultJson: text("result_json"),
    concludedAt: integer("concluded_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull()
  },
  (t) => [index("signal_experiments_tenant_idx").on(t.tenantId, t.state)]
);

/** The autopilot ledger. Every automated move is a row, reversible for 7 days. */
export const budgetMoves = sqliteTable(
  "signal_budget_moves",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    fromRef: text("from_ref").notNull(),
    toRef: text("to_ref").notNull(),
    amountMinor: integer("amount_minor").notNull(),
    currency: text("currency").notNull(),
    reason: text("reason").notNull(),
    evidenceJson: text("evidence_json"),
    approvedBy: text("approved_by").notNull(), // auto|user:<id>
    reversedBy: text("reversed_by"),
    reversedAt: integer("reversed_at"),
    reversibleUntil: integer("reversible_until").notNull(),
    ts: integer("ts").notNull()
  },
  (t) => [index("signal_budget_moves_idx").on(t.tenantId, t.ts)]
);

export const aeoPages = sqliteTable(
  "signal_aeo_pages",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    queryCluster: text("query_cluster").notNull(),
    locale: text("locale").notNull().default("en"),
    contentRef: text("content_ref").notNull(),
    citationsCheckJson: text("citations_check_json"),
    freshness: integer("freshness"), // last verified ts
    citedByJson: text("cited_by_json"), // which answer engines cite it
    status: text("status").notNull().default("draft"), // draft|published|stale|retired
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull()
  },
  (t) => [index("signal_aeo_tenant_idx").on(t.tenantId, t.queryCluster, t.locale)]
);

export const attributionEvents = sqliteTable(
  "signal_attribution_events",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    customerId: text("customer_id"),
    anonId: text("anon_id"),
    touchType: text("touch_type").notNull(), // impression|click|visit|lead|bind
    channel: text("channel").notNull(),
    campaignId: text("campaign_id"),
    creativeId: text("creative_id"),
    valueMinor: integer("value_minor"),
    currency: text("currency"),
    subjectRef: text("subject_ref"), // the bind/case it resolved to
    // docs/17 SIG-032, ADR-0112: the ad platform's own click id, captured on
    // /track and carried onto the bind, so the bind can be reported back to
    // the platform that bought the click (signal-conversions.ts).
    gclid: text("gclid"),
    fbclid: text("fbclid"),
    ts: integer("ts").notNull()
  },
  (t) => [
    index("signal_attr_tenant_idx").on(t.tenantId, t.ts),
    index("signal_attr_customer_idx").on(t.tenantId, t.customerId, t.ts),
    index("signal_attr_campaign_idx").on(t.tenantId, t.campaignId, t.ts)
  ]
);

/**
 * docs/17 SIG-032, ADR-0112. One row per (bind touch, ad account): what the
 * value-based bidding exporter did with that bind for that account. `sent`
 * and `skipped` are final — a bind goes to an account once; `failed` is
 * offered again on the next run. `detail` is the skip reason
 * (no_consent|no_value|no_match_key) or the platform's error.
 */
export const conversionExports = sqliteTable(
  "signal_conversion_exports",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    touchId: text("touch_id").notNull(), // -> signal_attribution_events.id (a bind)
    connectorId: text("connector_id").notNull(), // -> orbit_channel_connectors.id
    provider: text("provider").notNull(),
    status: text("status").notNull(), // sent|skipped|failed
    detail: text("detail"),
    valueMinor: integer("value_minor"),
    currency: text("currency"),
    attempts: integer("attempts").notNull().default(1),
    attemptedAt: integer("attempted_at").notNull(),
    exportedAt: integer("exported_at")
  },
  (t) => [
    uniqueIndex("signal_conversion_exports_uq").on(t.tenantId, t.touchId, t.connectorId),
    index("signal_conversion_exports_tenant_idx").on(t.tenantId, t.attemptedAt)
  ]
);

/** Spend actuals per channel/day — feeds CAC and the budget morning view (J-M2). */
export const spend = sqliteTable(
  "signal_spend",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    campaignId: text("campaign_id"),
    channel: text("channel").notNull(),
    day: text("day").notNull(), // YYYY-MM-DD
    amountMinor: integer("amount_minor").notNull(),
    currency: text("currency").notNull(),
    impressions: integer("impressions").notNull().default(0),
    clicks: integer("clicks").notNull().default(0),
    conversions: integer("conversions").notNull().default(0),
    source: text("source").notNull().default("manual"), // manual|api|import
    ts: integer("ts").notNull()
  },
  (t) => [uniqueIndex("signal_spend_uq").on(t.tenantId, t.campaignId, t.channel, t.day)]
);

/**
 * The acquisition outreach ledger (engines/signal-outreach.ts). One row per
 * drafted message: what was sent, to whom, on which channel, under whose
 * authority, and — when the loop closes — which policy it became. `state`
 * pending_approval|sent|failed|converted; `convertedRef` is the policy id a
 * bind resolved to, which is what makes "SIGNAL bought this customer" a row
 * you can click rather than a dashboard's word for it.
 */
export const outreach = sqliteTable(
  "signal_outreach",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    campaignId: text("campaign_id").notNull(),
    customerId: text("customer_id").notNull(),
    channel: text("channel").notNull(), // email|whatsapp|sms
    locale: text("locale").notNull().default("en"),
    text: text("text").notNull(),
    state: text("state").notNull().default("pending_approval"), // pending_approval|sent|failed|converted
    approvedBy: text("approved_by").notNull(), // auto|pending|user:<id>
    externalRef: text("external_ref"), // provider-side message id on send
    /** The ORBIT conversation the send went into — how a reply finds its campaign. */
    conversationId: text("conversation_id"),
    convertedRef: text("converted_ref"), // the policy id the loop closed on
    aiAuditId: text("ai_audit_id"),
    ts: integer("ts").notNull(),
    updatedAt: integer("updated_at")
  },
  (t) => [
    index("signal_outreach_tenant_idx").on(t.tenantId, t.ts),
    index("signal_outreach_campaign_idx").on(t.tenantId, t.campaignId, t.state),
    index("signal_outreach_customer_idx").on(t.tenantId, t.customerId, t.ts),
    index("signal_outreach_conversation_idx").on(t.tenantId, t.conversationId, t.ts),
    index("signal_outreach_ext_idx").on(t.tenantId, t.externalRef)
  ]
);

/**
 * One identified person SIGNAL has a reason to talk to (engines/signal-prospects.ts).
 * Filled from other modules' events, never by reading their tables (CLAUDE.md
 * rule 6, ADR-0091). Recording a prospect is not permission to contact one:
 * outreach still runs consent, quiet hours, the weekly cap and the approval gate.
 * `reason` quote_expired|churn_risk|no_policy; `state`
 * open|contacted|responded|converted|suppressed.
 */
export const prospects = sqliteTable(
  "signal_prospects",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    customerId: text("customer_id").notNull(),
    reason: text("reason").notNull(),
    /** What the model may say about why: the event's own facts, nothing more. */
    evidenceJson: text("evidence_json").notNull().default("{}"),
    score: integer("score").notNull().default(0), // 0-100
    /**
     * What the identified need is worth a year, in minor units of the tenant's
     * currency — sized from the fact that raised the prospect (the expired
     * quote's best premium, the churning policy's premium), never invented:
     * null is unsized, and `valueBasis` in evidenceJson says which. The
     * acquisition sweep ranks on score × a weight clamped around this
     * (signal-outreach.ts audienceMemberIds).
     */
    estAnnualPremiumMinor: integer("est_annual_premium_minor"),
    state: text("state").notNull().default("open"),
    sourceRef: text("source_ref"), // the row the event was about
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull()
  },
  (t) => [
    uniqueIndex("signal_prospects_uq").on(t.tenantId, t.customerId, t.reason),
    index("signal_prospects_reason_idx").on(t.tenantId, t.reason, t.state, t.score)
  ]
);

/**
 * What came back, at every scale at once: each row names its campaign (broad),
 * audience (niche) and person (individual), so one table rolls up three ways.
 * `kind` delivered|read|replied|lead|bind|opted_out.
 */
export const responses = sqliteTable(
  "signal_responses",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    campaignId: text("campaign_id"),
    audienceId: text("audience_id"),
    customerId: text("customer_id"),
    outreachId: text("outreach_id"),
    kind: text("kind").notNull(),
    ref: text("ref"), // the message, policy or consent it came from
    ts: integer("ts").notNull()
  },
  (t) => [
    // One of each kind per send: a redelivered receipt must not count twice.
    uniqueIndex("signal_responses_uq").on(t.tenantId, t.outreachId, t.kind),
    index("signal_responses_campaign_idx").on(t.tenantId, t.campaignId, t.ts),
    index("signal_responses_customer_idx").on(t.tenantId, t.customerId, t.ts)
  ]
);

/**
 * Who a lookalike audience holds (ADR-0113, docs/17 §SIG-028). A lookalike is a
 * ranked top-N, which no rule over tags can express, so its members are a
 * snapshot written at expansion and read by the outreach resolver through the
 * `lookalike.member` leaf. `score` 0..1000 and `matchedJson` (the seed cells
 * this person shares) are the inspectable "why" behind each row; the audience's
 * own `consentPurposes` is the strictest basis these members share, and the
 * resolver re-checks it against current consent at send time.
 */
export const audienceMembers = sqliteTable(
  "signal_audience_members",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    audienceId: text("audience_id").notNull(),
    customerId: text("customer_id").notNull(),
    score: integer("score").notNull(),
    matchedJson: text("matched_json").notNull().default("[]"),
    createdAt: integer("created_at").notNull()
  },
  (t) => [
    uniqueIndex("signal_audience_members_uq").on(t.tenantId, t.audienceId, t.customerId),
    index("signal_audience_members_customer_idx").on(t.tenantId, t.customerId)
  ]
);

/**
 * Where a cleared creative actually landed (docs/modules/signal.md §2.1, §4.2).
 *
 * The module could argue, plan, draft, clear and mark a campaign live while
 * nothing reached an ad account — the acceptance criterion in §8 ("brief → 20
 * compliant variants → publish to Meta+Google in under an hour") had no path at
 * all. This is the placement record: one row per creative per platform, holding
 * the platform's own id for what it created.
 *
 * Unique on (tenant, creative, provider) on purpose. The ad on the platform is
 * an immutable asset plus a placement, so re-publishing a creative that already
 * landed would orphan the first ad and leave two objects billing behind one
 * row — the publisher skips a successful placement instead, and retries only a
 * failure. `status` is the outcome of the last attempt, `error` its reason.
 */
export const creativePublishes = sqliteTable(
  "signal_creative_publishes",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    creativeId: text("creative_id").notNull(),
    /** The connector provider key: `meta-ads`, `google-ads`, `tiktok-ads`. */
    provider: text("provider").notNull(),
    /** The platform's own id — an ad id, a resource name. Null on a failure. */
    externalId: text("external_id"),
    status: text("status").notNull(), // published|failed
    error: text("error"),
    publishedAt: integer("published_at").notNull()
  },
  (t) => [
    uniqueIndex("signal_creative_publishes_uq").on(t.tenantId, t.creativeId, t.provider),
    index("signal_creative_publishes_creative_idx").on(t.tenantId, t.creativeId, t.status)
  ]
);

/**
 * One observation of whether an AI assistant cited us for a query
 * (docs/modules/signal.md §2.4, §4.5; J-M3).
 *
 * Before this table the only record of a citation was `signal_aeo_pages
 * .citedByJson` — a single mutable column whose one writer in the whole
 * repository was the demo seed. So "citation share" (cited ÷ published) was a
 * fixture, it read 0% on every tenant that was not the demo, and the 8-week
 * trend J-M3 asks for was not merely unmeasured but unmeasurable: one mutable
 * value cannot have a history. A row per sample can.
 *
 * Keyed by query rather than only by page, because §7 asks for "citation share
 * on the top-20 queries" and a cluster is not a query. `pageId` is null when a
 * sampled query has no page written for it yet, which is a fact worth keeping:
 * it is the gap the content plan exists to close.
 */
export const aeoCitations = sqliteTable(
  "signal_aeo_citations",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    /** -> signal_aeo_pages.id; null when nothing is published for this query. */
    pageId: text("page_id"),
    query: text("query").notNull(),
    locale: text("locale").notNull().default("en"),
    /** Which assistant answered — the connector's own label, so two engines can
     *  disagree about the same query without being averaged into one number. */
    assistant: text("assistant").notNull(),
    cited: integer("cited", { mode: "boolean" }).notNull(),
    /** The domains the answer did cite, so the board can name who took the box. */
    citedDomainsJson: text("cited_domains_json"),
    /** The answer's opening, trimmed — the evidence behind the verdict. */
    excerpt: text("excerpt"),
    sampledAt: integer("sampled_at").notNull()
  },
  (t) => [
    index("signal_aeo_citations_idx").on(t.tenantId, t.sampledAt),
    index("signal_aeo_citations_page_idx").on(t.tenantId, t.pageId, t.sampledAt)
  ]
);

/**
 * The tenant's house rules for marketing copy (docs/modules/signal.md §2.1:
 * "brand kit enforcement: tenant tokens, banned-claims list").
 *
 * Until this table existed the brand kit and the banned-claims list were two
 * strings the demo seed wrote into a campaign's `guardrailChecksJson` as
 * `"pass"`, and the admin screen rendered them as an attestation. So a real
 * marketing team saw a guardrail table saying "pass" on every campaign it
 * created, and the pre-flight's banned-claim scan was four hardcoded regexes
 * that no tenant could extend — a Saudi or Egyptian regulator's list had
 * nowhere to go.
 *
 * One row per tenant (unique on tenant_id): a brand kit is the brand's, not a
 * campaign's. The lists live in JSON because each is short, ordered by nothing,
 * and read whole — the same reason `moduleConfig` is a blob.
 */
export const brandKits = sqliteTable(
  "signal_brand_kits",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    /** Phrases the brand always runs; copy without them is flagged for a human. */
    requiredPhrasesJson: text("required_phrases_json").notNull().default("[]"),
    /** Words this brand never uses — a competitor's name, a register it avoids. */
    forbiddenWordsJson: text("forbidden_words_json").notNull().default("[]"),
    /** The tenant's own banned claims: `{pattern, isRegex?, note, severity?}`. */
    bannedClaimsJson: text("banned_claims_json").notNull().default("[]"),
    /** Bumped on every write, so a finding can name the kit it was checked against. */
    version: integer("version").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull()
  },
  (t) => [uniqueIndex("signal_brand_kits_uq").on(t.tenantId)]
);

/**
 * The incrementality study's durable record (ADR-0131,
 * docs/specs/acquisition-uplift-design.md §3.1). Append-only.
 *
 * SIG-059's holdout is a pure hash — the sender applies it and forgets, so the
 * control arm was never written down: `holdout ∧ ¬converted` is unrecoverable in
 * principle and per-segment uplift was unmeasurable. This log is the record. One
 * row per audience member who reached the holdout check in `recipientsFor`, sent
 * or skipped, so the intention-to-treat denominator survives.
 *
 * `arm` is the randomization (what the hash decided, feature-independent, so it
 * stays a valid control under any targeting policy); `disposition` is what
 * actually happened (the eligibility filters). Both arms face the same downstream
 * filters, so the ITT arms are defined by `arm`, not `disposition`: a treated
 * person later skipped for no consent is still treated-eligible. `holdoutBps` and
 * `saltVersion` are captured at decision time, so a later config change cannot
 * re-attribute history — the drift the pure-hash recompute was exposed to.
 */
export const holdoutAssignments = sqliteTable(
  "signal_holdout_assignments",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    customerId: text("customer_id").notNull(),
    campaignId: text("campaign_id"),
    audienceId: text("audience_id"),
    /**
     * Segment dimensions recorded at decision time, so re-segmenting never needs a
     * migration: `reason` = prospect.reason; product/channel mirror the demand-side
     * cell `segmentValue` ranks on.
     */
    reason: text("reason"),
    productId: text("product_id"),
    channelId: text("channel_id"),
    /** The randomization: treated|holdout. */
    arm: text("arm").notNull(),
    /** sent|held_out|skipped_suppressed|skipped_no_consent|skipped_no_channel|skipped_cap. */
    disposition: text("disposition").notNull(),
    /** Holdout bps in force at decision time — versioned so drift cannot corrupt the window. */
    holdoutBps: integer("holdout_bps").notNull(),
    /** The holdoutSalt value in force at decision time. */
    saltVersion: text("salt_version").notNull(),
    ts: integer("ts").notNull()
  },
  (t) => [
    index("signal_holdout_assignments_ts_idx").on(t.tenantId, t.ts),
    index("signal_holdout_assignments_arm_idx").on(t.tenantId, t.arm, t.disposition),
    index("signal_holdout_assignments_seg_idx").on(
      t.tenantId,
      t.reason,
      t.productId,
      t.channelId,
      t.arm
    )
  ]
);

/**
 * The lines a customer holds, accumulated forward-only from `axis.policy.issued`
 * (ADR-0131, docs/specs/acquisition-uplift-design.md §3.2).
 *
 * The event's `productId` + `premiumMinor` were discarded — the consumer only
 * flipped the prospect to `converted` (signal-prospects.ts:223-226). Capturing
 * them gives "lines held, at what money" with no new cross-module read (CLAUDE.md
 * rule 6): the facts ride the event. Forward-only, never backfilled (ADR-0130:
 * no invented history) — the ledger fills as policies issue from deploy onward.
 * Whitespace is then "lines revealed-wanted minus lines held", sized only from
 * money on the wire, never from a per-line benchmark (none exists anywhere).
 */
export const customerHoldings = sqliteTable(
  "signal_customer_holdings",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    customerId: text("customer_id").notNull(),
    productId: text("product_id"),
    /** Resolved from core_products.line at write (core-owned, rule-6-exempt). */
    line: text("line"),
    /** The money the policy event carried; null is unsized (ADR-0130). */
    premiumMinor: integer("premium_minor"),
    currency: text("currency"),
    /** The policy id this came from. */
    policyRef: text("policy_ref"),
    updatedAt: integer("updated_at").notNull()
  },
  (t) => [
    uniqueIndex("signal_customer_holdings_uq").on(t.tenantId, t.customerId, t.productId),
    index("signal_customer_holdings_customer_idx").on(t.tenantId, t.customerId)
  ]
);
