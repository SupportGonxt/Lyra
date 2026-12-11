import { and, eq, inArray, sql } from "drizzle-orm";
import { id as newId, schema } from "@lyra/db";
import { PROSPECT_CHURN_FLOOR, type Ctx, type Envelope } from "@lyra/core";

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
 * Open question, deliberately not decided here: **the prior does not decay.** A quote that
 * expired two years ago still scores 70 and still outranks every fresh lead, because the
 * constant never changes. Giving it a half-life would fix the ranking and would also move who
 * clears the outreach floor, which is a product decision.
 */
export const PROSPECT_PRIOR = { quote_expired: 70, no_policy: 30 } as const;

/** How the score was arrived at, carried into the prospect's evidence so a rank is explainable. */
export type ProspectScoreBasis = "prior" | "model";

async function upsert(
  ctx: Ctx,
  customerId: string,
  reason: ProspectReason,
  score: number,
  evidence: Record<string, unknown>,
  sourceRef: string | null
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
      await upsert(
        ctx,
        customerId,
        "quote_expired",
        PROSPECT_PRIOR.quote_expired,
        { productId: str("productId"), expiredAt: e.ts, scoreBasis: "prior" satisfies ProspectScoreBasis, scorePrior: PROSPECT_PRIOR.quote_expired },
        str("quoteRequestId")
      );
      return;
    }
    case "orbit.renewal.due": {
      const customerId = str("customerId");
      const score = typeof d.churnScore === "number" ? Math.round(d.churnScore) : null;
      if (!customerId || score === null || score < (ctx.policy.signalChurnProspectFloor ?? CHURN_PROSPECT_FLOOR)) return;
      // The score is orbit's own model output, not a prior — recorded as such so the two kinds
      // of number on this table are distinguishable after the fact.
      await upsert(ctx, customerId, "churn_risk", score, { expiryAt: d.expiryAt ?? null, scoreBasis: "model" satisfies ProspectScoreBasis }, str("policyRef"));
      return;
    }
    case "core.customers.created": {
      const customerId = str("id");
      if (customerId) {
        await upsert(
          ctx,
          customerId,
          "no_policy",
          PROSPECT_PRIOR.no_policy,
          { scoreBasis: "prior" satisfies ProspectScoreBasis, scorePrior: PROSPECT_PRIOR.no_policy },
          null
        );
      }
      return;
    }
    case "axis.policy.issued": {
      const customerId = str("customerId");
      if (customerId) await setState(ctx, customerId, "converted", ["open", "contacted", "responded"]);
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
