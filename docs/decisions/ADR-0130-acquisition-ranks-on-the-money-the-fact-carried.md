# ADR-0130 — Acquisition ranks on the money the fact carried

**Status:** accepted (2026-12-18)

**Decision.** A prospect carries `est_annual_premium_minor` — what the
identified need is worth a year — sized **only from the event payload that
raised it**: `dist.quote.expired` now carries the lapsed shop's
`bestPremiumMinor`, `orbit.renewal.due` now carries the churning policy's
`premiumMinor`. A fact that carried no money leaves the column NULL and writes
`valueBasis: "unsized"` into the evidence beside the existing `scoreBasis`; a
fact that carried money writes `"fact"`. Nothing is invented to fill the gap:
no benchmark fallback, no backfill of existing rows, no seed fabrication. The
acquisition sweep ranks prospects by **intent × value** — `score` weighted by
`est / tenant-median`, clamped to **0.5–2×** — instead of consuming the per-tick
cap in `customerId` order; unsized prospects weight 1.0, so the absence of data
neither helps nor hurts.

**Depends on:** ADR-0091 (a prospect is a fact about someone, not permission to
contact them — this sizes the fact and touches no gate); CLAUDE.md rule 6
(prospects are filled from other modules' *events*, never by reading their
tables — which is exactly why the premium rides the payload); docs/22 §5.1 (a
number with no currency beside it is not money — the prospect tab renders the
estimate in the tenant's functional currency).

**Touches:** `packages/db/src/schema/signal.ts` (`signalProspects`),
`packages/db/migrations/0057_yummy_next_avengers.sql`,
`apps/api/src/engines/dist-quote-expiry.ts`, `apps/api/src/engines/renewals.ts`,
`apps/api/src/engines/signal-prospects.ts` (sizing, `medianMinor`),
`apps/api/src/engines/signal-outreach.ts` (`audienceMemberIds` ordering),
`apps/web/app/components/fields.tsx` (money cell tenant-currency fallback),
`apps/web/app/modules/signal.ts` (prospects tab column).

## Context

The sweep sends up to a cap per tick (default 50) and stops. Before this
decision the prospect branch of `audienceMemberIds` ordered by `customerId`,
so the cap was consumed in id order: who got contacted first was an artefact of
when their customer row was created. Score existed but only as an audience
filter (`prospect.score` floor) and as a creative prompt — never as rank.
Meanwhile every fact that raises a prospect already touches money somewhere in
its own module: DIST knows the best premium the panel quoted; AXIS knows the
churning policy's premium. The value was one field away from the ranking, and
the events were the lawful carrier.

## Alternatives considered

- **Benchmark fallback for `no_policy`** (size from a product-line average):
  the only benchmarks in the codebase live in SCOUT's tables, and rule 6
  forbids SIGNAL reading them; a tenant-setting benchmark is a new surface with
  no writer. Rejected for v0 — `no_policy` stays unsized at weight 1.0. This is
  v1's share-of-wallet work, where the estimate earns its place from holdings
  and panel data rather than a constant.
- **Unclamped `est/median` weighting**: one commercial-line estimate would
  outrank every motor prospect in the tenant regardless of intent. Rejected —
  the clamp keeps value a tiebreak-strength signal, not an override.
- **Learned propensity-to-pay model**: no labelled conversion data per value
  decile exists yet. This decision starts collecting it (the holdout and
  attribution machinery from SIG-059 already measures conversion; value decile
  joins it in analysis). A model without that regression is a prior with extra
  steps.

## Consequences

- The fresh fact wins, including when it carried no money: a relapsed shop the
  panel never priced returns its prospect to unsized. The estimate always
  describes the *current* triggering fact, never a stale richer one.
- The median is computed per sweep from a bounded sample (5,000 sized
  open/contacted prospects, tenant-wide across reasons), so weights mean the
  same thing in every campaign the tick's global cap reaches.
- Consent, quiet hours, frequency caps, suppression floor, holdouts and the
  approval gates are untouched — this orders *who the cap reaches*, never
  *whether anyone may be contacted*.
- Migration `0057` is additive; every existing row is NULL, i.e. honestly
  unsized, and behaves exactly as before (weight 1.0).
