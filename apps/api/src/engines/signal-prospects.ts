import { and, eq, inArray, lte, sql } from "drizzle-orm";
import { id as newId, schema } from "@lyra/db";
import { PROSPECT_CHURN_FLOOR, type Ctx, type Envelope } from "@lyra/core";
import { SWEEP_MAX } from "./sweep.js";

// ADR-0091. The identified people SIGNAL has a reason to talk to, filled from
// other modules' events — never by reading their tables (CLAUDE.md rule 6).
// A prospect is a fact about someone, not permission to contact them: outreach
// still runs consent, quiet hours, the weekly cap and the approval gate.

export const PROSPECT_REASONS = ["quote_expired", "churn_risk", "no_policy"] as const;
export type ProspectReason = (typeof PROSPECT_REASONS)[number];

/** orbit.renewal.due's churnScore is 0-100 (renewals.ts); below this a renewal is routine. */
export const CHURN_PROSPECT_FLOOR = PROSPECT_CHURN_FLOOR;

/**
 * What each reason says about intent, as a **hand-set prior**.
 *
 * These are not measured propensities. Nobody regressed conversion on prospect reason, so 70
 * does not mean "70% likely to convert" and it is not a fitted score — it is a judgement that
 * a quote which expired is a raised hand and a customer who has never had a policy is a colder
 * lead. Naming it a prior is the point: the outreach floor compares against it
 * (`gte(signalProspects.score, floor)`), and a number used to decide who gets contacted should
 * not look like it was measured when it was chosen.
 *
 * `churn_risk` does not appear here because its score is real input — orbit's own churn model —
 * and is carried through unmodified.
 *
 * The prior **decays**, because the alternative was a claim the evidence cannot carry: with a
 * constant, a quote that lapsed two years ago scored 70 and outranked every fresh lead, and the
 * outreach floor read that as present intent. Intent is a decaying thing — a lapsed quote is a
 * raised hand that gets tired — so the score is the prior halved every 90 days from the fact it
 * rests on. `decayProspectScores` walks the open rows on the cron tick and rewrites the stored
 * score, so the column the floor filters on (`gte(score, floor)`) and the column outreach orders
 * by are both the decayed value rather than a number from the day the prospect appeared.
 *
 * Half-life is a judgement, not a measurement, and it is stated as one: 90 days means an expired
 * quote still carries more than half its weight for a quarter, which is roughly how long a
 * lapsed motor renewal stays winnable. It is exported so the judgement is visible and can be
 * re-tuned without archaeology.
 */
export const PROSPECT_PRIOR = { quote_expired: 70, no_policy: 30 } as const;

export const PROSPECT_PRIOR_HALF_LIFE_DAYS = 90;
const DAY_MS = 86_400_000;

/**
 * The prior, decayed to `ageDays` since the fact it rests on.
 *
 * Rounded rather than floored, so a prior decays through whole points instead of sticking at a
 * floor of its own; clamped at 0 because a fact dated in the future is a clock problem, not
 * extra intent.
 */
export function priorScoreAt(reason: (typeof PROSPECT_REASONS)[number], ageDays: number): number {
  if (reason === "churn_risk") {
    // Orbit's model score is real input, not a prior. It is never decayed here — see the sweep.
    return 0;
  }
  const base = PROSPECT_PRIOR[reason];
  return Math.round(base * Math.pow(0.5, Math.max(0, ageDays) / PROSPECT_PRIOR_HALF_LIFE_DAYS));
}

/** How the score was arrived at, carried into the prospect's evidence so a rank is explainable. */
export type ProspectScoreBasis = "prior" | "model";

/**
 * How the value estimate was arrived at, carried beside the scoreBasis in the
 * same evidence (ADR-0130). `fact` means the event that raised the prospect
 * carried the money — the expired shop's best premium, the churning policy's
 * premium. `unsized` means it did not, and nothing was invented to fill the
 * gap: a guess would rank on a number no fact stands behind.
 */
export type ProspectValueBasis = "fact" | "unsized";

/** A money figure an event's fact carried: a positive safe integer of minor units, or nothing. */
function sizedMinor(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
}

/**
 * A product's line, from core_products — core-owned, so rule-6-exempt (SIGNAL may
 * read it directly; it is the platform's shared catalogue, not another module's
 * private fact). Null when unknown, which callers treat as "cannot tell", never
 * as "not held".
 */
async function productLine(ctx: Ctx, productId: string): Promise<string | null> {
  const [p] = await ctx.db
    .select({ line: schema.products.line })
    .from(schema.products)
    .where(and(eq(schema.products.tenantId, ctx.tenantId), eq(schema.products.id, productId)));
  return p?.line ?? null;
}

/**
 * Does this customer already hold a policy on this line? Read from SIGNAL's own
 * event-sourced holdings ledger (signal_customer_holdings), never from AXIS — the
 * wallet is built forward from facts on the wire (ADR-0131 §3.2, CLAUDE.md rule 6).
 */
async function holdsLine(ctx: Ctx, customerId: string, line: string): Promise<boolean> {
  const [h] = await ctx.db
    .select({ id: schema.signalCustomerHoldings.id })
    .from(schema.signalCustomerHoldings)
    .where(
      and(
        eq(schema.signalCustomerHoldings.tenantId, ctx.tenantId),
        eq(schema.signalCustomerHoldings.customerId, customerId),
        eq(schema.signalCustomerHoldings.line, line)
      )
    );
  return h !== undefined;
}

/**
 * The median of the sized values, or null when nothing is sized — no median,
 * no value weighting, and the ranking falls back to intent alone rather than
 * dividing by an invented figure. An even count takes the mean of the two
 * middles, floored to stay an integer of minor units.
 */
export function medianMinor(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.floor((sorted[mid - 1]! + sorted[mid]!) / 2);
}

async function upsert(
  ctx: Ctx,
  customerId: string,
  reason: ProspectReason,
  score: number,
  evidence: Record<string, unknown>,
  sourceRef: string | null,
  estAnnualPremiumMinor: number | null
): Promise<void> {
  await ctx.db
    .insert(schema.signalProspects)
    .values({
      id: newId("psp", ctx.now),
      tenantId: ctx.tenantId,
      customerId,
      reason,
      evidenceJson: JSON.stringify(evidence),
      score,
      estAnnualPremiumMinor,
      state: "open",
      sourceRef,
      createdAt: ctx.now,
      updatedAt: ctx.now
    })
    .onConflictDoUpdate({
      target: [schema.signalProspects.tenantId, schema.signalProspects.customerId, schema.signalProspects.reason],
      // A fresh signal reopens a converted prospect (a new quote lapsed); a
      // withdrawn consent is never reopened by anything but the person.
      set: {
        evidenceJson: JSON.stringify(evidence),
        score,
        // The fresh fact wins, including when it carried no money: a lapsed
        // shop the panel never priced is unsized now, whatever the last one
        // was worth (ADR-0130).
        estAnnualPremiumMinor,
        sourceRef,
        state: sql`case when ${schema.signalProspects.state} = 'suppressed' then 'suppressed' else 'open' end`,
        updatedAt: ctx.now
      }
    });
}

async function setState(ctx: Ctx, customerId: string, to: string, from: string[]): Promise<void> {
  await ctx.db
    .update(schema.signalProspects)
    .set({ state: to, updatedAt: ctx.now })
    .where(
      and(
        eq(schema.signalProspects.tenantId, ctx.tenantId),
        eq(schema.signalProspects.customerId, customerId),
        inArray(schema.signalProspects.state, from)
      )
    );
}

export const markProspectsContacted = (ctx: Ctx, customerId: string) => setState(ctx, customerId, "contacted", ["open"]);
export const markProspectsResponded = (ctx: Ctx, customerId: string) =>
  setState(ctx, customerId, "responded", ["open", "contacted"]);

export async function onProspectSignal(ctx: Ctx, e: Envelope): Promise<void> {
  const d = e.data as Record<string, unknown>;
  const str = (k: string) => (typeof d[k] === "string" && d[k] ? (d[k] as string) : null);
  switch (e.type) {
    case "dist.quote.expired": {
      const customerId = str("customerId");
      if (!customerId) return; // anonymous shop: nobody identified
      const productId = str("productId");
      // The lapsed shop's best premium rode the event (dist-quote-expiry.ts);
      // a panel that never priced it leaves the need unsized, honestly.
      const bestPremiumMinor = sizedMinor(d.bestPremiumMinor);
      // Whitespace (E4c, ADR-0131 §3.4): a revealed-wanted line the customer
      // ALREADY holds is served, not whitespace, so a fresh quote for it must not
      // raise an acquisition prospect's value. Holdings are SIGNAL's own ledger
      // (rule 6) — read it, never AXIS. No product or no line → cannot tell →
      // size from the fact as before (ADR-0130 behaviour preserved).
      const line = productId ? await productLine(ctx, productId) : null;
      const heldLine = line ? await holdsLine(ctx, customerId, line) : false;
      const est = heldLine ? null : bestPremiumMinor;
      await upsert(
        ctx,
        customerId,
        "quote_expired",
        PROSPECT_PRIOR.quote_expired,
        {
          productId,
          expiredAt: e.ts,
          scoreBasis: "prior" satisfies ProspectScoreBasis,
          scorePrior: PROSPECT_PRIOR.quote_expired,
          valueBasis: (est === null ? "unsized" : "fact") satisfies ProspectValueBasis,
          ...(heldLine ? { heldLine: true } : {})
        },
        str("quoteRequestId"),
        est
      );
      return;
    }
    case "orbit.renewal.due": {
      const customerId = str("customerId");
      const score = typeof d.churnScore === "number" ? Math.round(d.churnScore) : null;
      if (!customerId || score === null || score < (ctx.policy.signalChurnProspectFloor ?? CHURN_PROSPECT_FLOOR)) return;
      // The score is orbit's own model output, not a prior — recorded as such so the two kinds
      // of number on this table are distinguishable after the fact.
      const est = sizedMinor(d.premiumMinor);
      await upsert(
        ctx,
        customerId,
        "churn_risk",
        score,
        {
          expiryAt: d.expiryAt ?? null,
          scoreBasis: "model" satisfies ProspectScoreBasis,
          valueBasis: (est === null ? "unsized" : "fact") satisfies ProspectValueBasis
        },
        str("policyRef"),
        est
      );
      return;
    }
    case "core.customers.created": {
      const customerId = str("id");
      if (customerId) {
        // Nobody has priced this need yet and CLAUDE.md rule 6 forbids sizing
        // it from another module's tables: unsized until a fact says otherwise.
        await upsert(
          ctx,
          customerId,
          "no_policy",
          PROSPECT_PRIOR.no_policy,
          {
            scoreBasis: "prior" satisfies ProspectScoreBasis,
            scorePrior: PROSPECT_PRIOR.no_policy,
            valueBasis: "unsized" satisfies ProspectValueBasis
          },
          null,
          null
        );
      }
      return;
    }
    case "axis.policy.issued": {
      const customerId = str("customerId");
      if (!customerId) return;
      // A bind flips any live prospect to converted (ADR-0091)...
      await setState(ctx, customerId, "converted", ["open", "contacted", "responded"]);
      // ...and records the holding the policy represents (E4a, ADR-0131 §3.2/§3.4):
      // the wallet ledger is built forward from the facts on the wire, never by
      // reading AXIS and never backfilled over policies bound before this existed.
      const productId = str("productId");
      if (!productId) return; // a holding with no product is not a line
      const line = await productLine(ctx, productId);
      const premiumMinor = sizedMinor(d.premiumMinor);
      const currency = str("currency");
      const policyRef = str("policyId");
      await ctx.db
        .insert(schema.signalCustomerHoldings)
        .values({
          id: newId("hold", ctx.now),
          tenantId: ctx.tenantId,
          customerId,
          productId,
          line,
          premiumMinor,
          currency,
          policyRef,
          updatedAt: ctx.now
        })
        .onConflictDoUpdate({
          target: [
            schema.signalCustomerHoldings.tenantId,
            schema.signalCustomerHoldings.customerId,
            schema.signalCustomerHoldings.productId
          ],
          // Fresh fact wins, including a null premium (a re-issue the panel never
          // priced is unsized now) — mirrors the prospect upsert discipline.
          set: { line, premiumMinor, currency, policyRef, updatedAt: ctx.now }
        });
      return;
    }
    case "core.consent.updated": {
      const customerId = str("customerId");
      const purposes = d.purposes as { marketing?: boolean } | undefined;
      if (customerId && purposes?.marketing === false) {
        await setState(ctx, customerId, "suppressed", ["open", "contacted", "responded", "converted"]);
      }
      return;
    }
  }
}

/** Open prospects per reason. Counts only — what a broad brief may show a model. */
export async function prospectCounts(ctx: Ctx): Promise<Partial<Record<ProspectReason, number>>> {
  const rows = await ctx.db
    .select({ reason: schema.signalProspects.reason, n: sql<number>`count(*)` })
    .from(schema.signalProspects)
    .where(and(eq(schema.signalProspects.tenantId, ctx.tenantId), eq(schema.signalProspects.state, "open")))
    .groupBy(schema.signalProspects.reason);
  return Object.fromEntries(rows.map((r) => [r.reason, r.n]));
}

/**
 * Age every open prior down to today's value.
 *
 * Runs on the cron tick **before** the acquisition sweep, so the ranking that decides who is
 * contacted is read from decayed scores rather than from the day each prospect first appeared.
 * Without this the half-life would only ever apply to a prospect being written, and a row is
 * written once — the score would be full weight forever and the decay would be decoration.
 *
 * `churn_risk` is carried through untouched: that score is orbit's own model output with its
 * own time base, and decaying it here would be this engine inventing a model it does not have.
 *
 * Rows visited more recently than a day are skipped, and every visited row has `updatedAt`
 * bumped whether or not its score moved. That is the property `SWEEP_MAX` demands
 * (engines/sweep.ts): a cap over rows that remain in the result set after processing starves
 * everything past the cap forever. Daily granularity is enough — the half-life is 90 days.
 */
export async function decayProspectScores(ctx: Ctx): Promise<number> {
  const stale = await ctx.db
    .select()
    .from(schema.signalProspects)
    .where(
      and(
        eq(schema.signalProspects.tenantId, ctx.tenantId),
        inArray(schema.signalProspects.state, ["open", "contacted"]),
        lte(schema.signalProspects.updatedAt, ctx.now - DAY_MS)
      )
    )
    .limit(SWEEP_MAX);

  let moved = 0;
  for (const row of stale) {
    const evidence = JSON.parse(row.evidenceJson) as Record<string, unknown> & { expiredAt?: unknown };
    const isPrior = evidence.scoreBasis === "prior" && row.reason !== "churn_risk";
    // The fact the prior rests on: the expiry for a lapsed quote, the row's own birth for a
    // customer who simply holds no policy — there is no event to date that one to.
    const factAt = typeof evidence.expiredAt === "number" ? evidence.expiredAt : row.createdAt;
    const ageDays = Math.max(0, (ctx.now - factAt) / DAY_MS);
    const score = isPrior ? priorScoreAt(row.reason as (typeof PROSPECT_REASONS)[number], ageDays) : row.score;

    await ctx.db
      .update(schema.signalProspects)
      .set({
        score,
        updatedAt: ctx.now,
        evidenceJson: JSON.stringify({ ...evidence, scoreAgeDays: Math.round(ageDays) })
      })
      .where(and(eq(schema.signalProspects.tenantId, ctx.tenantId), eq(schema.signalProspects.id, row.id)));
    if (score !== row.score) moved++;
  }
  return moved;
}
