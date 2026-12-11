import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import { id as newId, schema } from "@lyra/db";
import { cacRange, clickId, type CacRange, type Ctx, type Envelope } from "@lyra/core";
import { alias } from "drizzle-orm/sqlite-core";

// The acquisition funnel. `signal_attribution_events` was a dead seam: the
// table existed and north-snapshotter read it for CAC, but nothing ever wrote
// a row — so every funnel metric answered zero. This engine is the writer.
//
// Two write paths:
//   1. Public tracking — the pixel/SDK posts impression|click|visit touches
//      through the portal route (routes/portal.ts), keyed by anonId so a
//      visitor who never identifies still counts.
//   2. Event consumption — when AXIS issues a policy (`axis.policy.issued`),
//      the most recent attributed lead for that customer becomes a `bind`
//      touch, closing the funnel and giving SIGNAL a conversion to credit.
//
// Attribution is last-touch: the newest lead/click before the bind wins.
// That is the simplest model that answers "which campaign bought this
// customer", and it is what the budget autopilot's CAC window already assumes.

export type TouchType = "impression" | "click" | "visit" | "lead" | "bind";

/** Record one touch. Public tracking and event consumers both route here. */
export async function recordTouch(
  ctx: Ctx,
  touch: {
    touchType: TouchType;
    channel: string;
    campaignId?: string | null;
    creativeId?: string | null;
    customerId?: string | null;
    anonId?: string | null;
    valueMinor?: number | null;
    currency?: string | null;
    subjectRef?: string | null;
    /** docs/17 SIG-032: the ad platform's click id, when the landing URL carried one. */
    gclid?: string | null;
    fbclid?: string | null;
  }
): Promise<string> {
  const id = newId("att", ctx.now);
  await ctx.db.insert(schema.signalAttributionEvents).values({
    gclid: clickId(touch.gclid),
    fbclid: clickId(touch.fbclid),
    id,
    tenantId: ctx.tenantId,
    customerId: touch.customerId ?? null,
    anonId: touch.anonId ?? null,
    touchType: touch.touchType,
    channel: touch.channel,
    campaignId: touch.campaignId ?? null,
    creativeId: touch.creativeId ?? null,
    valueMinor: touch.valueMinor ?? null,
    currency: touch.currency ?? null,
    subjectRef: touch.subjectRef ?? null,
    ts: ctx.now
  });
  return id;
}

/**
 * When a policy is issued, close the funnel: find the most recent attributed
 * lead for that customer and stamp a `bind` touch carrying the policy's value.
 * Returns the bind touch id, or null when the customer has no attributed lead
 * (an organic bind — SIGNAL gets no credit, which is the honest answer).
 */
export async function onBindIssued(ctx: Ctx, event: Envelope): Promise<string | null> {
  const data = event.data as { policyId?: string; customerId?: string; premiumMinor?: number; currency?: string };
  const customerId = data.customerId;
  if (!customerId) return null;

  // Last-touch: the newest lead for this customer, regardless of campaign, is
  // the one the bind is credited to. A customer with no lead row was organic.
  const [lead] = await ctx.db
    .select()
    .from(schema.signalAttributionEvents)
    .where(
      and(
        eq(schema.signalAttributionEvents.tenantId, ctx.tenantId),
        eq(schema.signalAttributionEvents.customerId, customerId),
        eq(schema.signalAttributionEvents.touchType, "lead")
      )
    )
    .orderBy(desc(schema.signalAttributionEvents.ts))
    .limit(1);

  if (!lead) return null;

  // docs/17 SIG-032, ADR-0112: the click ids travel with the credit. A lead
  // captured on a form rarely carries them itself; the same visitor's earlier
  // anonymous click or visit does, so the newest one of those stands in.
  let clicks = { gclid: lead.gclid, fbclid: lead.fbclid };
  if (!clicks.gclid && !clicks.fbclid && lead.anonId) {
    const [prior] = await ctx.db
      .select({ gclid: schema.signalAttributionEvents.gclid, fbclid: schema.signalAttributionEvents.fbclid })
      .from(schema.signalAttributionEvents)
      .where(
        and(
          eq(schema.signalAttributionEvents.tenantId, ctx.tenantId),
          eq(schema.signalAttributionEvents.anonId, lead.anonId),
          sql`(${schema.signalAttributionEvents.gclid} is not null or ${schema.signalAttributionEvents.fbclid} is not null)`
        )
      )
      .orderBy(desc(schema.signalAttributionEvents.ts))
      .limit(1);
    if (prior) clicks = prior;
  }

  return recordTouch(ctx, {
    ...clicks,
    touchType: "bind",
    channel: lead.channel,
    campaignId: lead.campaignId,
    creativeId: lead.creativeId,
    customerId,
    anonId: lead.anonId,
    valueMinor: data.premiumMinor ?? null,
    currency: data.currency ?? null,
    subjectRef: data.policyId ?? null
  });
}

/** Funnel counts per campaign for a window — what the measurement screen reads. */
export async function funnelByCampaign(
  ctx: Ctx,
  since: number,
  until: number
): Promise<
  Array<{
    campaignId: string | null;
    channel: string;
    impressions: number;
    clicks: number;
    visits: number;
    leads: number;
    binds: number;
    valueMinor: number;
    /**
     * Distinct **people** at each stage, not touches.
     *
     * A person is one identity across an anonymous id and a customer id. `coalesce(customer_id,
     * anon_id)` was the first attempt and it was wrong: a visitor who browses anonymously and
     * later signs in is `anon_1` on the first four touches and `cus_1` on the fifth, so the
     * naive count reported two people. The anonymous ids are linked to the customer they
     * eventually belonged to first, then de-duplicated, so the ascent from browser to customer
     * is one person throughout.
     */
    people: { impressions: number; clicks: number; visits: number; leads: number; binds: number };
    /**
     * Touches carrying neither a customer id nor an anonymous id.
     *
     * These cannot be de-duplicated, cannot be joined to a person, and are therefore excluded
     * from `people` rather than counted once each. Reported so the gap is visible.
     */
    unidentifiable: number;
  }>
> {
  const ev = schema.signalAttributionEvents;
  // Grouped by identity as well as by stage, so the link between an anonymous id and the
  // customer it became can be read off the same rows. Cardinality is distinct people per
  // campaign, channel and stage — the thing being counted.
  const rows = await ctx.db
    .select({
      campaignId: ev.campaignId,
      channel: ev.channel,
      touchType: ev.touchType,
      customerId: ev.customerId,
      anonId: ev.anonId,
      n: sql<number>`count(*)`,
      value: sql<number>`coalesce(sum(${ev.valueMinor}), 0)`
    })
    .from(ev)
    .where(and(eq(ev.tenantId, ctx.tenantId), gte(ev.ts, since), sql`${ev.ts} < ${until}`))
    .groupBy(ev.campaignId, ev.channel, ev.touchType, ev.customerId, ev.anonId);

  // Which customer an anonymous browser turned out to be. The first association wins; the
  // window is the same one the funnel reports over, so the mapping never refers to a period
  // the reader cannot see.
  const anonToCustomer = new Map<string, string>();
  for (const row of rows) {
    if (row.customerId && row.anonId && !anonToCustomer.has(row.anonId)) {
      anonToCustomer.set(row.anonId, row.customerId);
    }
  }
  const personOf = (customerId: string | null, anonId: string | null): string | null => {
    if (customerId) return `c:${customerId}`;
    if (!anonId) return null;
    // The browser resolved to a customer: same person, so the same key.
    const linked = anonToCustomer.get(anonId);
    return linked ? `c:${linked}` : `a:${anonId}`;
  };

  type Stage = "impressions" | "clicks" | "visits" | "leads" | "binds";
  const STAGE_OF: Record<string, Stage> = {
    impression: "impressions",
    click: "clicks",
    visit: "visits",
    lead: "leads",
    bind: "binds"
  };

  const byKey = new Map<string, {
    campaignId: string | null;
    channel: string;
    impressions: number;
    clicks: number;
    visits: number;
    leads: number;
    binds: number;
    valueMinor: number;
    people: Record<Stage, Set<string>>;
    unidentifiable: number;
  }>();

  for (const row of rows) {
    const key = `${row.campaignId ?? "organic"}:${row.channel}`;
    const agg = byKey.get(key) ?? {
      campaignId: row.campaignId,
      channel: row.channel,
      impressions: 0,
      clicks: 0,
      visits: 0,
      leads: 0,
      binds: 0,
      valueMinor: 0,
      people: {
        impressions: new Set<string>(),
        clicks: new Set<string>(),
        visits: new Set<string>(),
        leads: new Set<string>(),
        binds: new Set<string>()
      },
      unidentifiable: 0
    };
    const person = personOf(row.customerId, row.anonId);
    const stage = STAGE_OF[row.touchType];
    if (!person) agg.unidentifiable += Number(row.n ?? 0);
    if (!stage) {
      // An unknown touch type is counted in no stage: the funnel has five and a row that is
      // not one of them must not be folded into the nearest.
      byKey.set(key, agg);
      continue;
    }
    agg[stage] += Number(row.n ?? 0);
    if (person) agg.people[stage].add(person);
    if (row.touchType === "bind") agg.valueMinor += Number(row.value ?? 0);
    byKey.set(key, agg);
  }

  return [...byKey.values()].map((agg) => ({
    campaignId: agg.campaignId,
    channel: agg.channel,
    impressions: agg.impressions,
    clicks: agg.clicks,
    visits: agg.visits,
    leads: agg.leads,
    binds: agg.binds,
    valueMinor: agg.valueMinor,
    people: {
      impressions: agg.people.impressions.size,
      clicks: agg.people.clicks.size,
      visits: agg.people.visits.size,
      leads: agg.people.leads.size,
      binds: agg.people.binds.size
    },
    unidentifiable: agg.unidentifiable
  }));
}

export interface AcquisitionCostRange {
  since: number;
  until: number;
  channel: string | null;
  currency: string | null;
  spendMinor: number;
  /** Binds credited last-touch — the reporting model, and the range's point. */
  binds: number;
  /** Null when nothing was acquired: there is no acquisition to price. */
  range: CacRange | null;
  /**
   * Bind touches carrying no currency, excluded when the window names one.
   *
   * A bind whose currency is unknown cannot be divided into a currency-scoped spend figure
   * without asserting it was in that currency. It is excluded — which overstates cost rather
   * than understating it — and counted here so the exclusion is visible instead of silently
   * narrowing the denominator.
   */
  bindsWithUnknownCurrency: number;
}

/**
 * docs/17 SIG-057, ADR-0109: what an acquisition cost, as an interval with its
 * method named. Same basis as NORTH's `cost_per_acquisition` — spend over
 * attributed `bind` touches in the window — so the range's point is that
 * metric exactly.
 *
 * For one channel the credit is model-dependent, and the envelope names it:
 * the fewest binds any single-credit model gives the channel are its
 * last-touch binds whose customer touched no other channel first; the most are
 * every bind whose customer touched it at all before binding. For SIGNAL as a
 * whole every model credits every bind, so the envelope collapses.
 */
export async function acquisitionCostRange(
  ctx: Ctx,
  window: { since: number; until: number; channel?: string | null; currency?: string | null }
): Promise<AcquisitionCostRange> {
  const channel = window.channel ?? null;
  const currency = window.currency ?? null;
  // The bind row is aliased `b` and named by that alias in raw SQL: drizzle
  // renders a column inside a select field unqualified, so `${column}` in the
  // correlated subquery would resolve to the inner `p` and compare the scan
  // against itself — true for every row.
  const touches = alias(schema.signalAttributionEvents, "b");
  const spend = schema.signalSpend;

  // The channels of every prior non-bind touch by the same customer, at or
  // before this bind, joined by U+001F. Constant SQL: the caller's `channel`
  // is compared in code below, so no request input reaches a raw fragment.
  const priorChannels = sql<string | null>`(select group_concat(p.channel, char(31))
      from signal_attribution_events p
      where p.tenant_id = b.tenant_id and p.customer_id = b.customer_id
        and p.touch_type <> 'bind' and p.ts <= b.ts)`;

  const [spent, rows] = await Promise.all([
    ctx.db
      .select({ v: sql<number>`coalesce(sum(${spend.amountMinor}), 0)` })
      .from(spend)
      .where(
        and(
          eq(spend.tenantId, ctx.tenantId),
          gte(spend.ts, window.since),
          lt(spend.ts, window.until),
          channel === null ? undefined : eq(spend.channel, channel),
          currency === null ? undefined : eq(spend.currency, currency)
        )
      )
      .then((rows) => rows[0]?.v ?? 0),
    ctx.db
      .select({ channel: touches.channel, currency: touches.currency, prior: priorChannels })
      .from(touches)
      .where(and(eq(touches.tenantId, ctx.tenantId), eq(touches.touchType, "bind"), gte(touches.ts, window.since), lt(touches.ts, window.until)))
  ]);
  // Currency scoping applies to BOTH sides of the ratio. Filtering spend alone divides a
  // single currency's spend by every currency's binds, which understates acquisition cost by
  // exactly the foreign share — and this is the figure NORTH republishes as `cost_per_acquisition`.
  const unknownCurrency = currency === null ? 0 : rows.filter((row) => row.currency === null).length;
  const scoped = currency === null ? rows : rows.filter((row) => row.currency === currency);

  const binds = scoped.map((row) => {
    const seen = row.prior ? row.prior.split("\u001f") : [];
    return { channel: row.channel, mixed: seen.some((c) => c !== row.channel), touched: channel !== null && seen.includes(channel) };
  });

  const credited = channel === null ? binds : binds.filter((bind) => bind.channel === channel);
  const creditLow = channel === null ? binds.length : credited.filter((bind) => !bind.mixed).length;
  const creditHigh = channel === null ? binds.length : binds.filter((bind) => bind.channel === channel || bind.touched).length;
  return {
    since: window.since,
    until: window.until,
    channel,
    currency,
    spendMinor: spent,
    binds: credited.length,
    range: cacRange({ spendMinor: spent, conversions: credited.length, creditLow, creditHigh }),
    bindsWithUnknownCurrency: unknownCurrency
  };
}
