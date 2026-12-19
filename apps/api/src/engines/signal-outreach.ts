import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { id as newId, schema } from "@lyra/db";
import {
  assertChannel,
  audit,
  checkOutreachDraft,
  emit,
  gate,
  inQuietHours,
  AppError,
  CONSENT_PURPOSES,
  LOOKALIKE_PURPOSES,
  consentCovers,
  type ConsentPurpose,
  type Ctx, moduleSettings, holdoutBpsConfigured, holdoutSalt, isHeldOut, segmentIncrementalityFor, upliftWeight } from "@lyra/core";
import { promptNouns, type Gateway, type PromptNouns } from "@lyra/model-gateway";
import { recordTouch } from "./signal-attribution.js";
import { currentPurposes, suppressedCustomerIds } from "./signal-consent.js";
import { suppressionFloor } from "./signal-suppression.js";
import { markProspectsContacted, medianMinor } from "./signal-prospects.js";
import { CREDIT_WINDOW_MS, recordResponse } from "./signal-responses.js";

// The send half of the publish loop (docs/27: "Content generation without the
// publish loop it advertises"). SIGNAL could draft compliant ar/en creative but
// nothing ever delivered it to a person — and `signal_attribution_events` had
// no `lead` writer either, so the funnel's middle was a dead seam and the bind
// loop-back (`onBindIssued`) had nothing to credit. This engine is both:
//
//   draft → consent gate → approval gate → send → lead touch → (AXIS bind)
//         → autopilot CAC window sees the channel → budget moves.
//
// Channels are the three that carry acquisition in the Gulf: email, WhatsApp
// and SMS (docs/modules/signal.md §2.1 lists WhatsApp templates as first-class;
// Snapchat/TikTok reach is paid-media, already covered by campaign channels).
// Every hop is inspectable: the drafted text carries ✦ provenance via its
// ai_audit_id, the consent check is `assertChannel(marketing)` at runtime, the
// send itself is consequential (CLAUDE.md §4) and gates on
// `signal.outreach_send`, and the lead touch is what lets NORTH and the
// cockpit say "SIGNAL bought this customer" with a row to point at.

export const OUTREACH_CHANNEL = ["email", "whatsapp", "sms"] as const;
export type OutreachChannel = (typeof OUTREACH_CHANNEL)[number];

/** Per-recipient weekly cap — mirrors the seed guardrail's frequencyCapPerWeek
 *  default so an engine default and a tenant guardrail agree out of the box. */
/** The weekly contact cap, exported so the guardrail record states the number it enforces. */
export const FREQUENCY_CAP_PER_WEEK = 2;

const WEEK_MS = 7 * 86_400_000;

/** A live acquisition campaign eligible for outreach. */
export interface OutreachCampaign {
  id: string;
  name: string;
  audienceId: string | null;
}

/** One recipient the sweep will draft for. */
interface Recipient {
  customerId: string;
  /** First channel opt-in that also has marketing purpose — checked again at
   *  send time; this only picks who to consider. */
  channel: OutreachChannel;
  address: string | null;
}

/**
 * Live acquisition campaigns for a tenant. `objective: "acq"` only — renewal
 * and cross-sell outreach belongs to ORBIT's journeys, which already own their
 * consent and cadence; two engines sending to one inbox is how frequency caps
 * get broken by arithmetic neither side sees.
 */
export async function acquisitionCampaigns(ctx: Ctx): Promise<OutreachCampaign[]> {
  return ctx.db
    .select({ id: schema.signalCampaigns.id, name: schema.signalCampaigns.name, audienceId: schema.signalCampaigns.audienceId })
    .from(schema.signalCampaigns)
    .where(
      and(
        eq(schema.signalCampaigns.tenantId, ctx.tenantId),
        eq(schema.signalCampaigns.objective, "acq"),
        eq(schema.signalCampaigns.state, "live"),
        isNull(schema.signalCampaigns.deletedAt)
      )
    );
}

/**
 * Audience members with a contactable channel. Consent-aware by construction:
 * the audience rule resolves members, then each member's latest consent row
 * must carry marketing purpose AND the channel opt-in the message would use.
 * A member with no qualifying channel is skipped, not errored — suppression is
 * the normal case, not an exception.
 */
export async function recipientsFor(ctx: Ctx, campaign: OutreachCampaign): Promise<Recipient[]> {
  if (!campaign.audienceId) return [];
  const members = await audienceMemberIds(ctx, campaign.audienceId);
  if (!members.length) return [];

  // The suppression floor (docs/modules/signal.md §2.2). Consent is checked per
  // member below; a recent purchase and a regulated complaint are checked here,
  // as floors rather than audience rules — a tenant may build any audience it
  // likes, and none of them may reach somebody these suppress. Scoped to the
  // members in hand, so the cost is the audience's, not the tenant's.
  const settings = moduleSettings(ctx.policy, "signal").settings;
  const floor = await suppressionFloor(ctx, settings, members);

  // Incrementality holdout (SIG-059). A person withheld from marketing has to be withheld by the
  // sender too, or the control group is contaminated and the readout ends up measuring the
  // sender's targeting rather than the marketing's effect. Same function, same salt as the
  // readout, so the two cannot drift.
  const holdoutBps = holdoutBpsConfigured(
    typeof settings["holdoutBps"] === "number" ? (settings["holdoutBps"] as number) : undefined
  );
  const salt = holdoutSalt(ctx.tenantId);

  // Every member's latest consent, in chunks: D1 binds at most 100 parameters
  // per statement, and the max(ts) subquery picks each customer's newest row.
  const consents: (typeof schema.consents.$inferSelect)[] = [];
  for (let i = 0; i < members.length; i += CHUNK) {
    consents.push(
      ...(await ctx.db
        .select()
        .from(schema.consents)
        .where(
          and(
            eq(schema.consents.tenantId, ctx.tenantId),
            inArray(schema.consents.customerId, members.slice(i, i + CHUNK)),
            sql`${schema.consents.ts} = (select max(c2.ts) from ${schema.consents} c2 where c2.customer_id = ${schema.consents.customerId} and c2.tenant_id = ${schema.consents.tenantId})`
          )
        ))
    );
  }
  const consentByCustomer = new Map(consents.map((c) => [c.customerId, c]));

  // The reason each member is a prospect right now, recorded beside the arm so the readout can
  // segment without a migration (ADR-0131 §3.1). One scoped query, chunked like the consent read
  // above; a customer may carry several prospect rows, so the highest score wins, ties broken by
  // customerId for a deterministic pick. A non-prospect audience leaves the map empty → reason null.
  const reasonByCustomer = new Map<string, string>();
  for (let i = 0; i < members.length; i += CHUNK) {
    const rows = await ctx.db
      .select({
        customerId: schema.signalProspects.customerId,
        reason: schema.signalProspects.reason,
        score: schema.signalProspects.score
      })
      .from(schema.signalProspects)
      .where(
        and(
          eq(schema.signalProspects.tenantId, ctx.tenantId),
          inArray(schema.signalProspects.customerId, members.slice(i, i + CHUNK)),
          // The same predicate the targeting branch below uses: the logged reason must be the
          // reason the member is targeted NOW. An expired or converted row could otherwise
          // out-score the live one and misattribute the segment the M1 rank weights
          // (register §68.4 #3).
          inArray(schema.signalProspects.state, ["open", "contacted"])
        )
      )
      .orderBy(desc(schema.signalProspects.score), schema.signalProspects.customerId);
    for (const r of rows) {
      if (!reasonByCustomer.has(r.customerId)) reasonByCustomer.set(r.customerId, r.reason);
    }
  }

  const out: Recipient[] = [];
  // Every member who reaches the holdout check is written to the durable assignment log — treated
  // and held-out alike — and the arm is a pure hash, so it is computable even for a member the
  // floor suppresses. The recipient set this returns is UNCHANGED: the log records the decision,
  // it does not make one. Disposition precedence mirrors the sender's skip order exactly.
  const assignments: (typeof schema.signalHoldoutAssignments.$inferInsert)[] = [];
  for (const customerId of members) {
    const arm = isHeldOut(customerId, salt, holdoutBps) ? "holdout" : "treated";
    const consent = consentByCustomer.get(customerId);
    let purposes: { marketing?: boolean } = {};
    let channels: Record<string, boolean> = {};
    let consented = false;
    if (consent) {
      try {
        purposes = JSON.parse(consent.purposesJson) as { marketing?: boolean };
        channels = JSON.parse(consent.channelOptinsJson) as Record<string, boolean>;
        consented = purposes.marketing === true;
      } catch {
        consented = false; // an unreadable consent row is no consent at all
      }
    }
    // Preference order: WhatsApp dominates response rates in the Gulf, then SMS, then email. The
    // first opted-in channel wins; the runtime gate re-checks before anything is sent.
    const channel = consented
      ? (["whatsapp", "sms", "email"] as const).find((c) => channels[c] === true)
      : undefined;
    // The floor is checked FIRST so it wins over held_out, matching the order the sender has
    // always used; then holdout, then consent (missing / unreadable / marketing not granted), then
    // channel.
    const disposition = floor.byCustomer.has(customerId)
      ? "skipped_suppressed"
      : arm === "holdout"
        ? "held_out"
        : !consented
          ? "skipped_no_consent"
          : !channel
            ? "skipped_no_channel"
            : "eligible";

    assignments.push({
      id: newId("asg", ctx.now),
      tenantId: ctx.tenantId,
      customerId,
      campaignId: campaign.id,
      audienceId: campaign.audienceId,
      reason: reasonByCustomer.get(customerId) ?? null,
      productId: null,
      channelId: null,
      arm,
      disposition,
      holdoutBps,
      saltVersion: salt,
      ts: ctx.now
    });

    if (channel && disposition === "eligible") out.push({ customerId, channel, address: null });
  }

  // Batched insert AFTER the loop and BEFORE the return, so the log is written whether or not the
  // sweep that called this goes on to send (ITT: assignment ≠ delivery — a later send failure must
  // not roll back the counterfactual). Chunked to stay under D1's 100-parameter-per-statement limit
  // (13 columns × 7 rows = 91), mirroring the consent read above and the lookalike insert.
  for (let i = 0; i < assignments.length; i += ASSIGN_CHUNK) {
    await ctx.db.insert(schema.signalHoldoutAssignments).values(assignments.slice(i, i + ASSIGN_CHUNK));
  }

  return out;
}

const CHUNK = 90;
// 13 columns per assignment row × 7 = 91 bound parameters, under D1's 100-per-statement limit.
const ASSIGN_CHUNK = 7;
const PAGE = 500;
// The value-weight median is a statistic over the tenant's sized prospects,
// not a census: a bounded, deterministic sample keeps it cheap, and a median
// moves by nothing worth ranking on past a few thousand figures.
const VALUE_SAMPLE = 5_000;

type Leaf = { field: string; op: string; value: unknown };

/** Reasons outreach may act on. Churn risk is a renewal, and renewals are ORBIT's journeys. */
const OUTREACH_REASONS = ["quote_expired", "no_policy"];

/**
 * Why the resolver cannot run this rule, or null when it can. An unrunnable
 * rule used to resolve to nobody at send time, silently; now it is refused
 * when a person writes it (ADR-0091).
 */
export function audienceRuleProblem(def: unknown): string | null {
  const leaves = collectLeaves(def);
  if (!leaves.length) return "no rule: add a tag or a prospect reason";
  for (const l of leaves) {
    if (l.field === "tagsJson" && l.op === "contains" && typeof l.value === "string") continue;
    if (l.field === "prospect.score" && l.op === "gte" && typeof l.value === "number") continue;
    if (l.field === "prospect.reason" && l.op === "eq") {
      if (l.value === "churn_risk") return "churn risk is reached by ORBIT's renewal journeys, not by acquisition outreach";
      if (OUTREACH_REASONS.includes(l.value as string)) continue;
    }
    // Suppression's own rule: it excludes, it is never sent to.
    if (l.field === "consent.marketing" && l.op === "eq" && l.value === false) continue;
    // A lookalike's members (ADR-0113): a table only expansion fills.
    if (l.field === "lookalike.member" && l.op === "eq" && l.value === true) continue;
    return `cannot resolve ${l.field} ${l.op}`;
  }
  if (leaves.some((l) => l.field === "prospect.score") && !leaves.some((l) => l.field === "prospect.reason")) {
    return "a prospect score needs a prospect reason";
  }
  return null;
}

// ADR-0131 MIGRATE M1 (spec §3.6, §5): the rank multiplier from measured uplift is computed
// ONCE per sweep tick — never per recipient — and cached. The TTL is the sweep cadence (two-way
// door, spec §7): a newly cleared segment starts moving the rank within one tick of expiry.
const UPLIFT_CACHE_TTL_MS = 5 * 60_000;
// Evidence window: mirrors the readout route's default (`days ?? 90` in routes/signal.ts) so the
// rank is weighted by the same study the operator sees at GET /v1/signal/incrementality/readout.
// Spec §8's 30-day windows are the stability-review cadence, not the weight's evidence window.
const UPLIFT_WINDOW_MS = 90 * 24 * 60 * 60_000;

/** `${tenantId}:${bps}` → when it was computed + the sparse reason → weight map (entries ≠ 1 only). */
const upliftCache = new Map<string, { at: number; weights: Map<string, number> }>();

/**
 * Measured-uplift weights by reason segment, SPARSE: only entries ≠ 1.0 are present, so a cold
 * start (empty log, underpowered segments, bps 0, failing readout) is an empty map and the rank
 * is exactly ADR-0130. Keyed by tenant AND study bps: a config change starts a new study
 * (spec §5 — arms are never mixed), so the cache must never serve the old study's weights under
 * the new one. Never throws: a slow or failing readout degrades the rank to the prior and leaves
 * the sweep alive; the failure is NOT cached, so the next tick retries. Exported so the
 * degrade-path catch is testable directly.
 */
export async function upliftWeightsByReason(ctx: Ctx): Promise<Map<string, number>> {
  try {
    // The study bps exactly as the readout route resolves it: the tenant's configured value.
    const settings = moduleSettings(ctx.policy, "signal").settings;
    const configured = typeof settings["holdoutBps"] === "number" ? (settings["holdoutBps"] as number) : undefined;
    const bps = holdoutBpsConfigured(configured);
    if (bps === 0) return new Map(); // no study → no weights, and nothing worth caching
    const key = `${ctx.tenantId}:${bps}`;
    const cached = upliftCache.get(key);
    if (cached && ctx.now - cached.at < UPLIFT_CACHE_TTL_MS) return cached.weights;
    const cells = await segmentIncrementalityFor(ctx, ctx.now - UPLIFT_WINDOW_MS, ctx.now, bps, "reason");
    const weights = new Map<string, number>();
    for (const [reason, cell] of cells) {
      const w = upliftWeight(cell);
      if (w !== 1) weights.set(reason, w);
    }
    upliftCache.set(key, { at: ctx.now, weights });
    return weights;
  } catch {
    // Spec §5: the readout advises the rank; it must never kill the sweep. The blast radius of a
    // failure is one tenant's rank falling back to ADR-0130 for one tick.
    return new Map();
  }
}

// Spec §8: the assignment log is kept 180 days (two-way door, §7). The purge is janitorial and
// bounded per tick — at most MAX_PURGE_BATCHES batches of ≤ 90 rows — so a tick's delete volume
// stays capped and each statement stays under D1's ~100-bound-param limit (90 ids + tenant).
const ASSIGNMENT_RETENTION_MS = 180 * 24 * 60 * 60_000;
const MAX_PURGE_BATCHES = 50;

/** Delete this tenant's assignment rows older than the retention window; returns rows deleted. */
async function purgeExpiredAssignments(ctx: Ctx): Promise<number> {
  const cutoff = ctx.now - ASSIGNMENT_RETENTION_MS;
  let purged = 0;
  for (let batch = 0; batch < MAX_PURGE_BATCHES; batch += 1) {
    const stale = await ctx.db
      .select({ id: schema.signalHoldoutAssignments.id })
      .from(schema.signalHoldoutAssignments)
      .where(and(eq(schema.signalHoldoutAssignments.tenantId, ctx.tenantId), lt(schema.signalHoldoutAssignments.ts, cutoff)))
      .limit(90);
    if (!stale.length) break;
    const ids = stale.map((r) => r.id);
    await ctx.db
      .delete(schema.signalHoldoutAssignments)
      .where(and(eq(schema.signalHoldoutAssignments.tenantId, ctx.tenantId), inArray(schema.signalHoldoutAssignments.id, ids)));
    purged += ids.length;
  }
  return purged;
}

/** Resolve an audience definition's member ids: tag leaves over customers,
 *  prospect leaves over SIGNAL's own prospects, a lookalike leaf over its
 *  member snapshot, intersected under `all` and joined under `any`. Anything
 *  else resolves to nobody — fail closed. */
export async function audienceMemberIds(ctx: Ctx, audienceId: string): Promise<string[]> {
  const [audience] = await ctx.db
    .select()
    .from(schema.signalAudiences)
    .where(and(eq(schema.signalAudiences.tenantId, ctx.tenantId), eq(schema.signalAudiences.id, audienceId)))
    .limit(1);
  if (!audience) return [];
  let def: unknown;
  try {
    def = JSON.parse(audience.definitionJson);
  } catch {
    return [];
  }
  if (audienceRuleProblem(def) !== null) return [];
  const leaves = collectLeaves(def);
  const any = Array.isArray((def as { any?: unknown }).any);

  const sets: Set<string>[] = [];
  for (const tag of leaves.filter((l) => l.field === "tagsJson")) {
    sets.push(
      await paged((offset) =>
        ctx.db
          .select({ id: schema.customers.id })
          .from(schema.customers)
          .where(and(eq(schema.customers.tenantId, ctx.tenantId), isNull(schema.customers.deletedAt), sql`${schema.customers.tagsJson} like ${`%${tag.value}%`}`))
          .orderBy(schema.customers.id)
          .limit(PAGE)
          .offset(offset)
      )
    );
  }
  const reasonLeaves = leaves.filter((l) => l.field === "prospect.reason");
  // An `any` audience listing several reasons is a union, so it resolves as ONE ranked query
  // spanning all of them (spec §3.6: rank = score × value × uplift can only reorder anything
  // when the segments share one ordered list — the resolver's own union semantics; the old
  // first-leaf-only read silently dropped every reason past the first. ADR-0131 M1). Under
  // `all` several reason leaves are degenerate — no row carries two reasons — and stay
  // first-leaf-only, exactly as before.
  const reasons =
    any && reasonLeaves.length > 1
      ? reasonLeaves.map((l) => l.value as string)
      : reasonLeaves.slice(0, 1).map((l) => l.value as string);
  if (reasons.length) {
    const floor = leaves.find((l) => l.field === "prospect.score")?.value as number | undefined;
    const open = and(eq(schema.signalProspects.tenantId, ctx.tenantId), inArray(schema.signalProspects.state, ["open", "contacted"]));
    // ADR-0130: the sweep sends up to a cap per tick, so the order IS the
    // targeting. Rank prospects by intent × value — the score weighted by the
    // prospect's sized annual premium against the tenant's median, clamped to
    // 0.5–2× so one huge estimate cannot starve everyone else and an unsized
    // prospect is neither helped nor hurt by the missing figure. The median is
    // tenant-wide across reasons, so weights mean the same thing in every
    // campaign the tick's global cap reaches. Nothing sized anywhere → no
    // median → the rank falls back to intent alone.
    const sized = await ctx.db
      .select({ est: schema.signalProspects.estAnnualPremiumMinor })
      .from(schema.signalProspects)
      .where(and(open, isNotNull(schema.signalProspects.estAnnualPremiumMinor)))
      .orderBy(schema.signalProspects.customerId)
      .limit(VALUE_SAMPLE);
    const median = medianMinor(sized.map((s) => s.est!));
    const rank = median
      ? sql`${schema.signalProspects.score} * (case
          when ${schema.signalProspects.estAnnualPremiumMinor} is null then 1.0
          when ${schema.signalProspects.estAnnualPremiumMinor} >= ${median * 2} then 2.0
          when ${schema.signalProspects.estAnnualPremiumMinor} * 2 <= ${median} then 0.5
          else ${schema.signalProspects.estAnnualPremiumMinor} * 1.0 / ${median} end)`
      : schema.signalProspects.score;
    // ADR-0131 M1 (spec §3.6): the measured-uplift weight of each reason this query spans —
    // sparse, so a cold start (empty log, underpowered segments, bps 0, failing readout) is an
    // empty map and the rank expression above is used UNTOUCHED: the rank is exactly ADR-0130,
    // byte-identical, until a segment clears the floor with a proven lift.
    const weights = await upliftWeightsByReason(ctx);
    const earned = (w: number | undefined): w is number => w !== undefined && Number.isFinite(w) && w !== 1;
    let ranked = rank;
    if (reasons.length === 1) {
      // One segment: a uniform positive scalar preserves the order within it (the observable
      // effect of uplift is across segments, in the multi-reason branch below). The multiply is
      // kept because spec §3.6 defines the composite; it degenerates to the untouched expression
      // whenever no weight is earned.
      const w = weights.get(reasons[0]!);
      if (earned(w)) ranked = sql`(${rank}) * ${w}`;
    } else {
      const cases = reasons.flatMap((r) => {
        const w = weights.get(r);
        return earned(w) ? [sql`when ${r} then ${w}`] : [];
      });
      if (cases.length) {
        // Reason keys and weights enter through drizzle parameter binding — tenant-authored
        // strings are never concatenated into SQL. A segment without an earned weight falls
        // through to 1.0. The tie-break is untouched: customerId, ascending.
        ranked = sql`(${rank}) * (case ${schema.signalProspects.reason} ${sql.join(cases, sql` `)} else 1.0 end)`;
      }
    }
    sets.push(
      await paged((offset) =>
        ctx.db
          .select({ id: schema.signalProspects.customerId })
          .from(schema.signalProspects)
          .where(
            and(
              open,
              reasons.length === 1
                ? eq(schema.signalProspects.reason, reasons[0]!)
                : inArray(schema.signalProspects.reason, reasons),
              floor === undefined ? undefined : gte(schema.signalProspects.score, floor)
            )
          )
          .orderBy(desc(ranked), schema.signalProspects.customerId)
          .limit(PAGE)
          .offset(offset)
      )
    );
  }
  if (leaves.some((l) => l.field === "lookalike.member")) {
    sets.push(await lookalikeMemberIds(ctx, audienceId, audience.consentPurposes));
  }
  if (!sets.length) return [];
  const [first, ...rest] = sets;
  const out = any
    ? new Set(sets.flatMap((x) => [...x]))
    : new Set([...first!].filter((id) => rest.every((x) => x.has(id))));
  return [...out];
}

/**
 * A lookalike's snapshot, re-checked against *current* consent (ADR-0113): a
 * member stays reachable only while they still grant every purpose the
 * audience's basis names — never fewer than the two being scored needed — and
 * are neither erased nor suppressed. The basis was the strictest the members
 * shared at expansion; a withdrawal since then is a withdrawal now.
 */
async function lookalikeMemberIds(ctx: Ctx, audienceId: string, consentPurposes: string): Promise<Set<string>> {
  const rows = await ctx.db
    .select({ id: schema.signalAudienceMembers.customerId })
    .from(schema.signalAudienceMembers)
    .innerJoin(
      schema.customers,
      and(
        eq(schema.customers.tenantId, schema.signalAudienceMembers.tenantId),
        eq(schema.customers.id, schema.signalAudienceMembers.customerId)
      )
    )
    .where(
      and(
        eq(schema.signalAudienceMembers.tenantId, ctx.tenantId),
        eq(schema.signalAudienceMembers.audienceId, audienceId),
        isNull(schema.customers.deletedAt)
      )
    );
  const ids = rows.map((r) => r.id);
  const named = consentPurposes.split(",").map((p) => p.trim());
  const required: ConsentPurpose[] = [
    ...new Set<ConsentPurpose>([...LOOKALIKE_PURPOSES, ...CONSENT_PURPOSES.filter((p) => named.includes(p))])
  ];
  const purposes = await currentPurposes(ctx, ids);
  const suppressed = await suppressedCustomerIds(ctx);
  return new Set(ids.filter((id) => !suppressed.has(id) && consentCovers(purposes.get(id) ?? null, required)));
}

async function paged(page: (offset: number) => Promise<{ id: string }[]>): Promise<Set<string>> {
  const out = new Set<string>();
  for (let offset = 0; ; offset += PAGE) {
    const rows = await page(offset);
    for (const r of rows) out.add(r.id);
    if (rows.length < PAGE) return out;
  }
}

function collectLeaves(node: unknown): Leaf[] {
  if (!node || typeof node !== "object") return [];
  const o = node as Record<string, unknown>;
  if (typeof o.field === "string" && typeof o.op === "string") {
    return [{ field: o.field, op: o.op, value: o.value }];
  }
  const inner = Array.isArray(o.all) ? o.all : Array.isArray(o.any) ? o.any : [];
  return inner.flatMap(collectLeaves);
}

/**
 * Frequency cap: how many outreach sends this customer has already received
 * across ALL campaigns in the trailing week. Cross-campaign by design — a cap
 * counted per campaign is not a cap, it is multiplication.
 */
export async function recentSendCount(ctx: Ctx, customerId: string): Promise<number> {
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)` })
    .from(schema.signalOutreach)
    .where(
      and(
        eq(schema.signalOutreach.tenantId, ctx.tenantId),
        eq(schema.signalOutreach.customerId, customerId),
        gte(schema.signalOutreach.ts, ctx.now - WEEK_MS)
      )
    );
  return row?.n ?? 0;
}

/**
 * Quiet hours moved to packages/core (`quiet-hours.ts`) when ORBIT's journey
 * engine needed the same floor: two modules reaching the same window makes it
 * a core concern, and importing it from here would be exactly the cross-module
 * import CLAUDE.md rule 6 forbids. Re-exported so this module's callers and
 * its own tests keep one name for it.
 */
export { inQuietHours } from "@lyra/core";

export interface DraftedOutreach {
  customerId: string;
  channel: OutreachChannel;
  text: string;
  locale: "en" | "ar";
  complianceStatus: "passed" | "flagged";
  aiAuditId: string | null;
}

/**
 * Draft one message per recipient from the campaign's winning creative, in the
 * recipient's own language, through the gateway (CLAUDE.md rule 3). The model
 * personalises the campaign's approved copy; it never invents a price, a
 * discount or a coverage promise — the reply is groundedness-checked against
 * the evidence lines and compliance-checked like any other creative, and a
 * flagged or ungrounded draft is dropped rather than queued.
 */
export async function draftOutreach(
  ctx: Ctx,
  gateway: Gateway,
  campaign: OutreachCampaign,
  recipient: Recipient,
  creativeText: string,
  nouns: PromptNouns
): Promise<DraftedOutreach | null> {
  const [customer] = await ctx.db
    .select({ nameJson: schema.customers.nameJson, locale: schema.customers.locale })
    .from(schema.customers)
    .where(and(eq(schema.customers.tenantId, ctx.tenantId), eq(schema.customers.id, recipient.customerId)))
    .limit(1);
  const locale: "en" | "ar" = customer?.locale === "ar" || ctx.locale === "ar" ? "ar" : "en";
  const name = firstName(customer?.nameJson);

  const why = await prospectReason(ctx, recipient.customerId, nouns);
  const evidenceLines = [
    `Campaign: ${campaign.name}`,
    `Approved copy to personalise: ${creativeText}`,
    `Recipient first name: ${name ?? "unknown"}`,
    ...(why ? [`Why this person: ${why}`] : []),
    `Channel: ${recipient.channel}`,
    `Language: ${locale === "ar" ? "Arabic" : "English"}`
  ];

  try {
    const res = await gateway.complete(ctx, {
      module: "signal",
      purpose: "outreach.draft",
      tier: "fast",
      subjectRef: `signal_campaign:${campaign.id}`,
      locale,
      messages: [
        {
          role: "system",
          content:
            `You write one short ${recipient.channel} acquisition message for a ${nouns.domain} brand, in ${locale === "ar" ? "Arabic" : "English"}, addressed to ${name ?? "the recipient"} by first name. ` +
            "Personalise the approved copy below — do not invent prices, discounts, deadlines or coverage promises. " +
            "If a reason is given for writing to this person, acknowledge it plainly and state no fact beyond it. " +
            "No superlatives against the market, no guarantees of acceptance. Under 90 words. Reply with the message text only."
        },
        { role: "user", content: evidenceLines.join("\n") }
      ]
    });

    const text = res.text.trim();
    if (!text) return null;
    // Two gates before anything is queueable: groundedness (no number the
    // evidence lacked) and the same compliance classifier every creative
    // passes. Either failing drops the draft — a bad message is not a smaller
    // message.
    const gateResult = checkOutreachDraft(text, evidenceLines);
    if (!gateResult.ok) {
      return {
        customerId: recipient.customerId,
        channel: recipient.channel,
        text,
        locale,
        complianceStatus: "flagged",
        aiAuditId: res.auditId
      };
    }
    return {
      customerId: recipient.customerId,
      channel: recipient.channel,
      text,
      locale,
      complianceStatus: "passed",
      aiAuditId: res.auditId
    };
  } catch {
    return null;
  }
}

/**
 * The one fact about this person the model may use (ADR-0091): the newest
 * reason SIGNAL holds for them, in words, with its date. Nothing else from the
 * prospect row — and nobody else's — reaches the prompt.
 */
async function prospectReason(ctx: Ctx, customerId: string, nouns: PromptNouns): Promise<string | null> {
  const [p] = await ctx.db
    .select({ reason: schema.signalProspects.reason, evidenceJson: schema.signalProspects.evidenceJson })
    .from(schema.signalProspects)
    .where(
      and(
        eq(schema.signalProspects.tenantId, ctx.tenantId),
        eq(schema.signalProspects.customerId, customerId),
        inArray(schema.signalProspects.reason, OUTREACH_REASONS),
        inArray(schema.signalProspects.state, ["open", "contacted"])
      )
    )
    .orderBy(desc(schema.signalProspects.score))
    .limit(1);
  if (!p) return null;
  if (p.reason === "no_policy") return `they are known to us but hold no ${nouns.contract} yet`;
  const at = (JSON.parse(p.evidenceJson) as { expiredAt?: number }).expiredAt;
  return `their quote expired${typeof at === "number" ? ` on ${new Date(at).toISOString().slice(0, 10)}` : ""} without being taken up`;
}

function firstName(nameJson: string | undefined | null): string | null {
  if (!nameJson) return null;
  try {
    const parsed = JSON.parse(nameJson) as unknown;
    const full =
      typeof parsed === "string"
        ? parsed
        : parsed && typeof parsed === "object"
          ? ((parsed as Record<string, unknown>).full ?? (parsed as Record<string, unknown>).en)
          : null;
    return typeof full === "string" && full.trim() ? full.trim().split(/\s+/)[0]! : null;
  } catch {
    return null;
  }
}

export interface SendOutcome {
  sent: number;
  pendingApproval: number;
  skippedQuietHours: number;
  skippedCap: number;
  droppedFlagged: number;
}

/**
 * The sweep: draft, gate, send, attribute. Runs from the nightly tick after
 * `runBudgetAutopilot` (same scheduler slot) and from POST /v1/signal/outreach/run.
 *
 * Quiet hours skip silently-by-design: the message stays for the next awake
 * tick rather than sending at 23:00 Riyadh. The approval gate follows the
 * budget-move idiom exactly — `gate()` returning means auto-approved or
 * already-approved; `approval_required` parks the send as pending for the
 * approvals queue.
 */
export async function runAcquisitionSweep(
  ctx: Ctx,
  gateway: Gateway,
  opts: {
    deliver?: (channel: OutreachChannel, to: string, text: string) => Promise<Delivered | string | null>;
    limit?: number;
    /**
     * Opens the connector's sealed secrets for a first-contact send. Passed by
     * the caller that has the Worker env: no Ctx carries one (`ctxFor` never
     * sets it), so reading it off the ctx found nothing in production.
     */
    env?: { FIELD_KEY?: string | undefined };
  } = {}
): Promise<SendOutcome> {
  const outcome: SendOutcome = { sent: 0, pendingApproval: 0, skippedQuietHours: 0, skippedCap: 0, droppedFlagged: 0 };
  // Retention janitor (spec §8), BEFORE the quiet-hours return: a purge is not a send, and the
  // quiet ticks are exactly when the log keeps growing. Bounded per tick, tenant-scoped, and a
  // failure changes nothing about who may be contacted — so it is swallowed rather than allowed
  // to kill the sweep (this engine has no logging convention; the next tick retries).
  try {
    await purgeExpiredAssignments(ctx);
  } catch {
    // intentionally silent
  }
  if (inQuietHours(ctx.now, ctx.policy.timezone)) return outcome;

  const campaigns = await acquisitionCampaigns(ctx);
  const nouns = promptNouns(ctx.policy.domainPack);
  const limit = opts.limit ?? 50;

  for (const campaign of campaigns) {
    const recipients = await recipientsFor(ctx, campaign);
    // Winning creative: the campaign's newest passed creative in either
    // locale — the same row the studio would show as review-ready.
    const [creative] = await ctx.db
      .select({ contentRef: schema.signalCreatives.contentRef, locale: schema.signalCreatives.locale })
      .from(schema.signalCreatives)
      .where(
        and(
          eq(schema.signalCreatives.tenantId, ctx.tenantId),
          eq(schema.signalCreatives.campaignId, campaign.id),
          eq(schema.signalCreatives.complianceStatus, "passed")
        )
      )
      .orderBy(desc(schema.signalCreatives.createdAt))
      .limit(1);
    if (!creative) continue;

    for (const recipient of recipients) {
      if (outcome.sent + outcome.pendingApproval >= limit) return outcome;

      if ((await recentSendCount(ctx, recipient.customerId)) >= FREQUENCY_CAP_PER_WEEK) {
        outcome.skippedCap++;
        continue;
      }

      const drafted = await draftOutreach(ctx, gateway, campaign, recipient, creative.contentRef, nouns);
      if (!drafted) continue;
      if (drafted.complianceStatus === "flagged") {
        outcome.droppedFlagged++;
        continue;
      }

      const outreachId = newId("otr", ctx.now);
      let approvedBy = "auto";
      try {
        const approval = await gate(ctx, {
          policyKey: "signal.outreach_send",
          subjectRef: `signal-outreach:${outreachId}`,
          context: {
            campaignId: campaign.id,
            channel: drafted.channel,
            customerId: recipient.customerId,
            locale: drafted.locale
          }
        });
        approvedBy = approval?.decidedBy ?? "auto";
      } catch (err) {
        if (err instanceof AppError && err.code === "approval_required") {
          approvedBy = "pending";
        } else {
          throw err;
        }
      }

      // Deliver only what was actually authorised. Write-after-send, same as
      // orbit-channel-outbound: a failed delivery must not leave a row
      // claiming "sent".
      let externalRef: string | null = null;
      let conversationId: string | null = null;
      if (approvedBy !== "pending") {
        const out = opts.deliver
          ? await opts.deliver(drafted.channel, recipient.customerId, drafted.text)
          : await deliverInline(ctx, opts.env ?? {}, drafted.channel, recipient.customerId, drafted.text);
        ({ externalRef, conversationId } = typeof out === "string" ? { externalRef: out, conversationId: null } : (out ?? { externalRef: null, conversationId: null }));
      }

      await ctx.db.insert(schema.signalOutreach).values({
        id: outreachId,
        tenantId: ctx.tenantId,
        campaignId: campaign.id,
        customerId: recipient.customerId,
        channel: drafted.channel,
        locale: drafted.locale,
        text: drafted.text,
        state: approvedBy === "pending" ? "pending_approval" : externalRef ? "sent" : "failed",
        approvedBy,
        externalRef,
        conversationId,
        aiAuditId: drafted.aiAuditId,
        ts: ctx.now
      });

      if (approvedBy === "pending") {
        outcome.pendingApproval++;
        continue;
      }
      if (!externalRef) continue;

      // THE LOOP: the send becomes a lead touch carrying campaign + channel,
      // which is exactly the row onBindIssued credits a bind to and the row
      // the autopilot's CAC window and the cockpit funnel read. Without this
      // insert, nothing downstream can ever say SIGNAL acquired anyone.
      await recordTouch(ctx, {
        touchType: "lead",
        channel: drafted.channel,
        campaignId: campaign.id,
        customerId: recipient.customerId
      });
      // ADR-0091: the send is the denominator every scale's rates divide by.
      const [sentRow] = await ctx.db.select().from(schema.signalOutreach).where(eq(schema.signalOutreach.id, outreachId));
      await recordResponse(ctx, sentRow!, "lead");
      await markProspectsContacted(ctx, recipient.customerId);
      outcome.sent++;
    }
  }
  return outcome;
}

/**
 * Inline delivery. Email/WhatsApp provider connectors are credential-gated
 * (same posture as signal-creative's publish half), so the default delivery
 * writes the message into ORBIT's outbound path when a connector exists for
 * the tenant and returns null otherwise — the sweep still records the attempt
 * honestly as `failed` rather than pretending. A tenant that wires a real
 * provider passes `deliver` and the loop closes end-to-end.
 */
export interface Delivered {
  externalRef: string | null;
  /** The ORBIT conversation it went into — how a reply finds this send. */
  conversationId: string | null;
}

/** The person's own address on a channel: the first email, or a phone as a WhatsApp id (digits only). */
async function addressOn(ctx: Ctx, channel: OutreachChannel, customerId: string): Promise<string | null> {
  const [person] = await ctx.db
    .select({ emailsJson: schema.customers.emailsJson, phonesJson: schema.customers.phonesJson })
    .from(schema.customers)
    .where(and(eq(schema.customers.tenantId, ctx.tenantId), eq(schema.customers.id, customerId)))
    .limit(1);
  const first = (json: string | null | undefined) => (JSON.parse(json ?? "[]") as unknown[]).find((v): v is string => typeof v === "string") ?? null;
  if (channel === "email") return first(person?.emailsJson)?.toLowerCase() ?? null;
  if (channel === "whatsapp") return first(person?.phonesJson)?.replace(/\D/g, "") || null;
  return null;
}

async function deliverInline(
  ctx: Ctx,
  env: { FIELD_KEY?: string | undefined },
  channel: OutreachChannel,
  customerId: string,
  text: string
): Promise<Delivered | null> {
  // Runtime consent check — the pick-time read is advisory, this is the gate.
  await assertChannel(ctx, customerId, channel, { marketing: true });
  const [connector] = await ctx.db
    .select()
    .from(schema.orbitChannelConnectors)
    .where(
      and(
        eq(schema.orbitChannelConnectors.tenantId, ctx.tenantId),
        eq(schema.orbitChannelConnectors.transport, channel),
        eq(schema.orbitChannelConnectors.status, "active")
      )
    )
    .limit(1);
  if (!connector) return null;
  // ADR-0093: first contact. The person need not have written in: their handle
  // on this connector is the one already known, else their own address on the
  // channel, and the conversation a reply will land in is opened here.
  const [known] = await ctx.db
    .select({ handle: schema.orbitChannelIdentities.handle })
    .from(schema.orbitChannelIdentities)
    .where(
      and(
        eq(schema.orbitChannelIdentities.tenantId, ctx.tenantId),
        eq(schema.orbitChannelIdentities.connectorId, connector.id),
        eq(schema.orbitChannelIdentities.customerId, customerId)
      )
    )
    .limit(1);
  const handle = known?.handle ?? (await addressOn(ctx, channel, customerId));
  if (!handle) return null;
  if (!known) {
    await ctx.db
      .insert(schema.orbitChannelIdentities)
      .values({ id: newId("cid", ctx.now), tenantId: ctx.tenantId, connectorId: connector.id, handle, customerId, createdAt: ctx.now })
      .onConflictDoNothing();
  }
  const { dispatchOutbound } = await import("./orbit-channel-outbound.js");
  let [conversation] = await ctx.db
    .select()
    .from(schema.orbitConversations)
    .where(
      and(
        eq(schema.orbitConversations.tenantId, ctx.tenantId),
        eq(schema.orbitConversations.connectorId, connector.id),
        eq(schema.orbitConversations.externalRef, handle)
      )
    )
    .orderBy(desc(schema.orbitConversations.updatedAt))
    .limit(1);
  if (!conversation) {
    const row = {
      id: newId("cnv", ctx.now),
      tenantId: ctx.tenantId,
      customerId,
      channel: connector.transport,
      externalRef: handle,
      connectorId: connector.id,
      state: "bot",
      lastMessageAt: ctx.now,
      createdAt: ctx.now,
      updatedAt: ctx.now
    };
    await ctx.db.insert(schema.orbitConversations).values(row);
    [conversation] = await ctx.db.select().from(schema.orbitConversations).where(eq(schema.orbitConversations.id, row.id));
  }
  if (!conversation) return null;
  const sent = await dispatchOutbound(ctx, env as never, conversation, connector, text);
  return { externalRef: sent.externalRef, conversationId: conversation.id };
}

/**
 * The loop-back proof. Called from dispatch when a bind lands: if the bind's
 * credited lead touch came from an outreach send, stamp the outreach row
 * `converted`, emit `signal.acquisition.closed`, and audit it. This is the
 * row the cockpit's loop panel reads to say "this customer came from this
 * message" — attribution you can click, not a dashboard's word for it.
 */
export async function onLeadConverted(ctx: Ctx, customerId: string, policyId: string): Promise<boolean> {
  const [lead] = await ctx.db
    .select()
    .from(schema.signalAttributionEvents)
    .where(
      and(
        eq(schema.signalAttributionEvents.tenantId, ctx.tenantId),
        eq(schema.signalAttributionEvents.customerId, customerId),
        eq(schema.signalAttributionEvents.touchType, "lead"),
        // ADR-0131 spec §4: lead→bind credit is a window, not all history.
        // gte mirrors recentSend (signal-responses.ts): a bind exactly
        // CREDIT_WINDOW_MS after the lead still credits; a tick later does not.
        gte(schema.signalAttributionEvents.ts, ctx.now - CREDIT_WINDOW_MS)
      )
    )
    .orderBy(desc(schema.signalAttributionEvents.ts))
    .limit(1);
  if (!lead?.campaignId) return false;

  const [outreach] = await ctx.db
    .select()
    .from(schema.signalOutreach)
    .where(
      and(
        eq(schema.signalOutreach.tenantId, ctx.tenantId),
        eq(schema.signalOutreach.campaignId, lead.campaignId),
        eq(schema.signalOutreach.customerId, customerId),
        eq(schema.signalOutreach.state, "sent")
      )
    )
    .orderBy(desc(schema.signalOutreach.ts))
    .limit(1);
  if (!outreach) return false;

  await ctx.db
    .update(schema.signalOutreach)
    .set({ state: "converted", convertedRef: policyId, updatedAt: ctx.now })
    .where(eq(schema.signalOutreach.id, outreach.id));
  await recordResponse(ctx, outreach, "bind", policyId);

  await emit(ctx, {
    module: "signal",
    type: "signal.acquisition.closed",
    subject: outreach.id,
    data: { campaignId: outreach.campaignId, customerId, policyId, channel: outreach.channel }
  });
  await audit(ctx, {
    action: "signal.acquisition.closed",
    subjectRef: `signal-outreach:${outreach.id}`,
    after: { campaignId: outreach.campaignId, customerId, policyId, channel: outreach.channel }
  });
  return true;
}

