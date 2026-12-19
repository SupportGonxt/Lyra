# ADR-0131 — Record the counterfactual, then rank acquisition on measured uplift

**Status:** accepted (2026-12-18) — EXPAND landed failure-first (migration
0058 + assignment log + `segmentIncrementalityFor` + live readout wiring +
fact-based wallet). MIGRATE M1 landed (2026-12-19): the composite rank
`score × value × uplift` is live but data-gated at runtime — the per-sweep
weight map stays empty until a segment is `lift_proven` with both arms at
the 200 floor, so the rank behaves exactly as ADR-0130 until the log earns
entries; resolver refinement disclosed there: a multi-reason `any` audience
now resolves as ONE ranked union (spec §3.6). CONTRACT (retire the prior)
stays dormant behind the same data gate. Disposition was refined at build time:
`recipientsFor` records `eligible` (reached the send set), not `sent`/
`skipped_cap`, which the downstream send loop owns and `signal_outreach` makes
derivable (register §68). Supersedes nothing; extends
ADR-0130's `prior × value` rank with a measured causal term once the data exists.

**Decision.** Before ranking acquisition on causal uplift, **persist the
treatment assignment that makes uplift measurable**: an append-only
`signal_holdout_assignments` log written in `recipientsFor` for every audience
member evaluated — arm (`treated`/`holdout`, the pure-hash randomization),
disposition (`sent`/`held_out`/`skipped_*`, what actually happened), the segment
dimensions (`reason`, `productId`, `channelId`), and the `holdoutBps` +
`saltVersion` in force at decision time. Then rank each **segment** by measured
uplift, reusing `incrementalityReadout` **untouched** (its `MIN_PER_ARM = 200`
floor, pooled two-proportion z-test and `Z_CRITICAL = 1.96` guardrail come for
free), degrading to ADR-0130's `prior × value` composite for every segment below
the floor. Size the wallet **only from money facts already on the wire** — a
forward-only `signal_customer_holdings` ledger accumulated from
`axis.policy.issued`, whose `productId`/`premiumMinor` are discarded today — and
never from an absolute per-line benchmark, because none exists.

**Depends on:** ADR-0091 (prospects are written by events and nothing else);
ADR-0130 (value sized from the fact that carried it; no invented baseline);
CLAUDE.md rule 6 (events over cross-module reads); SIG-059 (person-level
incrementality holdout); `packages/core/src/signal-incrementality.ts` (the pure
estimator and the deterministic hash assignment).

**Touches (proposed):** `packages/db/src/schema/signal.ts` (new
`signal_holdout_assignments`, `signal_customer_holdings`);
`apps/api/src/engines/signal-outreach.ts` (`recipientsFor` writes assignments);
`packages/core/src/signal-incrementality.ts` (new `segmentIncrementalityFor`
beside `incrementalityFor`); `apps/api/src/routes/signal.ts` (fix the dead
`holdoutBps` wiring; add `?segment=` readout); `apps/web/app/routes/signal.shared.ts`
(fix the stale mirror type); `apps/api/src/engines/renewals.ts`
(`orbit.renewal.due` += `productId`); `apps/api/src/engines/group-commission.ts`
(group-bind emit += `productId`/`channelId`);
`apps/api/src/engines/signal-prospects.ts` (consume `axis.policy.issued`
holdings; whitespace sizing); `signal-outreach.ts` `audienceMemberIds` rank
(MIGRATE phase only).

## Context (the measurements that forced this shape)

- **The floor forbids per-person uplift.** `MIN_PER_ARM = 200`,
  `Z_CRITICAL = 1.96` (`signal-incrementality.ts:47,50`). Below 200 eligible per
  arm the verdict is `underpowered` with `neededPerArm`. Uplift is a
  **per-segment** signal or it is noise.
- **The randomization is already perfect and free.** `holdoutBucket =
  hash32(salt:customerId) % 10000` (FNV-1a + avalanche, "deterministic across
  processes and deploys", `:62,79-93`); the sender honours it
  (`signal-outreach.ts:138`). Because the bucket is a hash of the person and
  independent of features, **it stays a valid random control under any targeting
  policy** — ranking on uplift does not contaminate the holdout. This is the
  property most growth stacks lack and cannot retrofit.
- **The control arm is not durable and is partly unrecoverable.**
  `holdout ∧ converted` survives only while `holdoutBps` never changes (a
  mutable `policyJson` setting, no version history, `module-config.ts:28-35`);
  `holdout ∧ ¬converted` is unrecoverable **in principle** — the
  eligible-but-skipped population is written nowhere (rule-tree audiences resolve
  dynamically; `signal_audience_members` is written only by lookalike expansion,
  `signal-lookalike.ts:119`). You cannot reconstruct a denominator that was never
  recorded. **Uplift is therefore forward-only.**
- **The existing readout is structurally dead in the UI.** The route takes
  `holdoutBps` only from a query param (`routes/signal.ts:464`) the UI never
  sends (`signal-demand.tsx:39`), so `holdoutBpsConfigured(undefined) = 0` →
  verdict `no_holdout`, every time. The UI mirror type
  (`signal.shared.ts:182-197`, fields `binds`/`holdoutBps`) is stale against the
  real API (`converted`/`ratePct`). A causal feature ships broken.
- **Granularity is global only.** `incrementalityFor` has no `GROUP BY`
  (`:240-266`); per-campaign/audience/reason/channel lift is ABSENT.
- **No absolute wallet baseline exists anywhere** (see the whitespace audit):
  `core_products` carries `line` but no premium; `scout_panel_bench` stores
  basis-point *indices* only and is SCOUT-owned/blocked; `dist_offerings.
  minPremiumMinor` is a per-offering floor and DIST-owned/blocked. Even waiving
  rule 6, "total insurable value per line" has no source.

## Drivers (quality attributes, ranked — the design's constraints)

1. **Statistical honesty.** Never rank on noise. Below the 200/arm floor a
   segment degrades to the ADR-0130 prior; `underpowered` yields `neededPerArm`,
   never a fabricated number. A wrong uplift signal is worse than the hand-set
   prior it would replace.
2. **Rule-6 compliance.** Holdings and whitespace come from event payloads only;
   SIGNAL never reads AXIS/DIST/SCOUT tables (CLAUDE.md, ADR-0091).
3. **Guardrail preservation.** Consent, quiet hours, frequency caps, suppression
   floor, the holdout itself and the approval gates are untouched. Uplift
   *reorders who the existing cap reaches*; it never widens reach.
4. **Durable, drift-proof measurement.** The assignment log records arm +
   `holdoutBps` + `saltVersion` at decision time, fixing today's recompute
   fragility.
5. **Graceful cold start.** Every new signal falls back to `prior × value` until
   the data supports otherwise; the system is never worse than v0 while it learns.
6. **Cost / complexity.** Reuse the pure estimator and verdicts untouched; the
   smallest new surface is one log table, one holdings table, one segment
   function, and additive payload fields.
7. **Freshness / latency.** Segment readouts are computed per sweep and cached,
   never per recipient.

## Alternatives rejected

- **Rank on per-prospect uplift now.** Below `MIN_PER_ARM = 200` it is pure
  noise; the z-test cannot clear 1.96 per person. Rejected.
- **Reconstruct historical uplift.** The `holdout ∧ ¬converted` cell is
  unrecoverable — the eligible population was never written. Physically
  impossible, not merely hard. Rejected.
- **Benchmark-based total-wallet sizing.** No absolute per-line premium source
  exists (and the index-only SCOUT bench is rule-6-blocked). Inventing a baseline
  is exactly what ADR-0130 forbids. Rejected; whitespace is sized only from
  revealed facts.
- **Rank on `incrementalityFor` as-is.** Global-only, ITT over quote-requesters,
  and it recomputes the arm with the *current* `holdoutBps` (drift-prone). Wrong
  granularity and not durable. Rejected as the ranking source — but revived, and
  fixed, as the tenant-facing readout.
- **Train an ML propensity/uplift model now.** No labelled, durable data exists
  (the log doesn't yet). A model without that regression is a prior with extra
  steps. Deferred to the CONTRACT phase, data-gated.
- **Store holdout membership as a table the sender reads.** The design keeps
  assignment a pure hash "so the two cannot drift" (`:17-20`). The log *records*
  the decision for measurement; it is never the *source* of assignment. Rejected.

## Consequences

**Gets harder.** A new append-only row per evaluated audience member per sweep.
Worst case ≈ a 5,000-member prospect audience every `CRON_INTERVAL_MS` (default
5 min) → bounded by a retention window (§spec 6) and a segment index; only
members reaching the holdout check need arm rows. The assignment write must be
ordered so a later send failure does not roll it back (ITT: assignment ≠
delivery).

**Gets cheaper.** The rank self-improves from measured causality with no new
modelling; the dead incrementality readout comes alive; whitespace becomes
fact-based and rule-6-clean; `holdoutBps` drift stops corrupting history.

**Revisit when (numbers).** A segment switches from prior to measured uplift the
moment its verdict leaves `underpowered` (both arms ≥ 200 eligible) **and** z
clears 1.96. Retire the decayed hand-set prior for a segment once its uplift
verdict is stable (same sign, z > 1.96) across three consecutive 30-day windows.
Reconsider an absolute wallet baseline only if SCOUT ever emits a per-line
premium in money on an event, or a tenant-set benchmark surface gains a writer.
A stable `lift_reversed` segment is a **guardrail alert to stop outreach**, not a
negative rank weight — surfaced, never silently acted on.
