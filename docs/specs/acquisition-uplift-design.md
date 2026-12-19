# Acquisition targeting — record the counterfactual, then rank on uplift

Companion spec to **ADR-0131**. Extends ADR-0130's `prior × value` acquisition
rank with a measured causal term, and ADR-0091's event-only prospect fill with a
fact-based wallet. Not a `gap-*` doc: this closes no numbered feature-gap item,
it is new design. Builds on `docs/modules/signal.md` §2.2 and
`docs/specs/gap-signal-design.md` (Studio); none of that changes.

**Status: proposed — design only. No engine/schema change lands until approved,
then it is built failure-first with the verification bar in §10.**

---

## 0. The one-paragraph version

Lyra already randomises: `isHeldOut` is a deterministic per-person hash the
sender honours, independent of features, so it is a valid control **under any
targeting policy**. Lyra already estimates: `incrementalityReadout` is a pure
two-proportion z-test with a `MIN_PER_ARM = 200` floor and honest verdicts. What
Lyra never did is **write down the control arm** — so uplift is unrecoverable for
the past and unmeasurable per segment for the future. This spec adds the missing
record (an append-only assignment log), a segment-granular readout that reuses
the estimator untouched, and a fact-based wallet from holdings the code already
sees and throws away. The rank **degrades to ADR-0130 exactly** until a segment
clears the floor; it never ranks on noise.

---

## 1. Constraints and measurements (why the design has this shape)

| Fact | Value | Source |
| --- | --- | --- |
| Min eligible per arm before a verdict | `MIN_PER_ARM = 200` | `signal-incrementality.ts:47` |
| Significance threshold | `Z_CRITICAL = 1.96` | `:50` |
| Recommended / max holdout | `1000` / `5000` bps; **off unless configured** | `:34,40,30-33` |
| Assignment | pure hash `hash32(salt:customerId) % 10000`, never stored | `:62,79-93,17-20` |
| Sender skip order | suppression floor → **holdout** → consent → channel | `signal-outreach.ts:135-158` |
| Existing readout | global ITT over `dist_quote_requests`, **no GROUP BY** | `signal-incrementality.ts:240-266` |
| Readout wiring | route reads `holdoutBps` from query param the UI never sends → always `no_holdout` | `routes/signal.ts:464`, `signal-demand.tsx:39` |
| UI mirror type | stale: `binds`/`holdoutBps` vs real `converted`/`ratePct` | `signal.shared.ts:182-197` |
| Conversion truth | `dist_quote_requests.state='converted'` (ITT, demand side) | `signal-incrementality.ts:227-231` |
| Sweep interval | `CRON_INTERVAL_MS` default 300000 (5 min) | `node.ts:166-183` |
| Prospect audience cap | 5000 (`LOOKALIKE_CAP`) | `signal-lookalike.ts:23` |
| Send cap per tick | 50 (`runAcquisitionSweep`) | `signal-outreach.ts:497` |
| Absolute per-line premium baseline | **ABSENT everywhere** (core_products has no premium; SCOUT bench is basis-point indices + blocked; dist_offerings.minPremiumMinor is a per-offering floor + blocked) | whitespace audit |

**The unrecoverable cell.** `holdout ∧ ¬converted` was never written: rule-tree
audience membership resolves dynamically and is snapshotted only by lookalike
expansion (`signal-lookalike.ts:119`); skips leave no trace. Uplift is therefore
**forward-only** — there is no migration that reconstructs history.

---

## 2. Quality attributes, ranked (the design's drivers)

1. **Statistical honesty** — never rank on noise; below the floor, degrade to the
   prior; `underpowered` reports `neededPerArm`, never a number.
2. **Rule-6 compliance** — holdings/whitespace from event payloads only; SIGNAL
   reads no AXIS/DIST/SCOUT table.
3. **Guardrail preservation** — consent, quiet hours, frequency cap, suppression
   floor, holdout, approval gates untouched. Uplift reorders *who the cap reaches*,
   never *whether anyone may be contacted*.
4. **Durable, drift-proof measurement** — arm + `holdoutBps` + `saltVersion`
   recorded at decision time.
5. **Graceful cold start** — never worse than ADR-0130 while learning.
6. **Cost / complexity** — estimator reused untouched; smallest new surface.
7. **Freshness / latency** — readouts per sweep + cached, never per recipient.

---

## 3. Contracts (decided first; everything else follows)

### 3.1 `signal_holdout_assignments` — new table (ONE-WAY door, append-only)

`packages/db/src/schema/signal.ts`, migration `00NN_signal_holdout_assignments.sql`.

| column | type | notes |
| --- | --- | --- |
| `id` | text pk | `newId("asg", ts)` |
| `tenant_id` | text notNull | |
| `customer_id` | text notNull | |
| `campaign_id` | text | the campaign being evaluated |
| `audience_id` | text | |
| `reason` | text | segment dim = `prospect.reason` |
| `product_id` | text | segment dim |
| `channel_id` | text | segment dim |
| `arm` | text notNull | `treated` \| `holdout` — **the randomization** (pure hash result) |
| `disposition` | text notNull | `held_out` \| `skipped_suppressed` \| `skipped_no_consent` \| `skipped_no_channel` \| `eligible` — the eligibility decision at send time; `sent`/`skipped_cap` are applied downstream and derivable from `signal_outreach`, not stored here |
| `holdout_bps` | integer notNull | bps in force at decision time |
| `salt_version` | text notNull | `holdoutSalt` value at decision time |
| `ts` | integer notNull | decision time |

Indexes: `(tenant_id, ts)`; `(tenant_id, arm, disposition)`;
`(tenant_id, reason, product_id, channel_id, arm)` for the segment readout.

**Arm vs disposition is the load-bearing distinction.** `arm` is the experiment
(what the hash says); `disposition` is what actually happened (the eligibility
filters). Both arms face identical downstream filters, so the **ITT arms are
defined by `arm`, not `disposition`** — a held-out person is `arm='holdout',
disposition='held_out'`; a treated person later skipped for no consent is
`arm='treated', disposition='skipped_no_consent'` and still counts in the treated
*eligible* denominator (intention to treat). Recording `arm` for every member who
reaches the holdout check is what makes the control denominator durable.

Compatibility: additive table; N-1 consumers unaffected. **One-way** because
future re-segmentation depends on these dimension columns existing from day one —
get them wrong and the accumulated history is unusable.

### 3.2 `signal_customer_holdings` — new table (ONE-WAY door, forward-only)

| column | type | notes |
| --- | --- | --- |
| `id` | text pk | |
| `tenant_id` | text notNull | |
| `customer_id` | text notNull | |
| `product_id` | text | from the event |
| `line` | text | resolved from `core_products.line` at write (core-owned, rule-6-exempt) |
| `premium_minor` | integer | the money the event carried; null = unsized |
| `currency` | text | |
| `policy_ref` | text | sourceRef (the policy id) |
| `updated_at` | integer | |

`uniqueIndex (tenant_id, customer_id, product_id)` — one row per held line,
upserted on re-issue. **Forward-only, no backfill** (ADR-0130: never invent
history); the ledger fills as policies issue from deploy onward.

### 3.3 Event payload additions (ONE-WAY doors, additive only — consumers N-1)

- `orbit.renewal.due` (`renewals.ts`): **+= `productId`** (the due-select already
  reads the policy; add `productId` to the select and a `productByPolicy` map
  beside the existing `premiumByPolicy`). `line` is resolved by the consumer from
  `core_products`, not carried.
- `axis.policy.issued` group-bind path (`group-commission.ts:84-97`):
  **+= `productId`, `channelId`** (the single-bind path at `routes/axis.ts:972-988`
  already carries both; the group path drops them, so held-line accounting is
  incomplete without this).

Both additive: existing consumers ignore new fields. **One-way** because they are
cross-module contracts.

### 3.4 Consumer change — `signal-prospects.ts`

- `axis.policy.issued` (today only flips state to `converted`, `:223-226`):
  **also** upsert `signal_customer_holdings` from the payload's
  `productId`/`premiumMinor`/`currency` (resolve `line` via `core_products`).
- **Whitespace sizing** (refines ADR-0130, does not replace it): a prospect's
  revealed-wanted line (from `dist.quote.expired.productId`) that is **not** in
  `signal_customer_holdings` is whitespace → size `estAnnualPremiumMinor` from
  that event's `bestPremiumMinor` (existing behaviour). A line the customer
  already holds is served, not whitespace → it does not raise an acquisition
  prospect's value. The wallet is "lines revealed-wanted minus lines held", sized
  only from money on the wire. Lines neither held nor shopped stay **unsized**
  (no baseline exists) — honestly `null`, weight 1.0.

### 3.5 `segmentIncrementalityFor` — new function beside `incrementalityFor`

```ts
export type SegmentKey = "reason" | "product_channel" | "global";
export async function segmentIncrementalityFor(
  ctx: Ctx, since: number, until: number, holdoutBps: number, segment: SegmentKey
): Promise<Map<string, IncrementalityReadout>>
```

- Reads `signal_holdout_assignments` for the window (durable `arm` + segment
  dims), joins the conversion outcome from `dist_quote_requests.state='converted'`
  on `customerId` (same ITT definition as `incrementalityFor` and `segmentValue`).
- Accumulates into `Map<segmentValue, {treated: Arm, holdout: Arm}>`, feeds each
  cell to `incrementalityReadout` **untouched**. The estimator, `MIN_PER_ARM`,
  z-test and verdicts are a black box this never modifies (two-way door).
- **Drift-proof:** because each row carries `holdout_bps` + `salt_version`, the
  readout never re-derives the arm with today's config. Where rows are absent
  (pre-deploy history) it may fall back to `isHeldOut` recompute but MUST label
  the result `source: "recomputed"` (drift-exposed) vs `"log"`.
- `segmentValue` key: `reason` → `prospect.reason`; `product_channel` →
  `` `${productId}:${channelId}` `` (mirrors `signal-segment-value.ts:96`).

### 3.6 Rank contract — `audienceMemberIds` (MIGRATE phase, gated per segment)

Current (ADR-0130): `rank = score × clamp(est/median, 0.5, 2)`, tie-break
`customerId`. New composite:

```
rank = score × valueWeight × upliftWeight     (tie-break customerId)
valueWeight  = clamp(est/median, 0.5, 2)       # ADR-0130, unchanged
upliftWeight = segment cleared the floor ? clamp(1 + shrink(absoluteLiftPct), 0.5, 2) : 1.0
```

- `shrink(x)` = empirical-Bayes shrink toward 0, weight `n/(n+k)`, `n` = min arm
  eligible, `k` a tunable constant (two-way door). The `[0.5, 2]` clamp is the
  same blast-radius discipline as value: no segment can multiply the cap's reach.
- **Per-segment gate:** a segment contributes `upliftWeight ≠ 1.0` only when its
  verdict is `lift_proven` **and** both arms ≥ `MIN_PER_ARM`. `underpowered`,
  `inconclusive`, `no_holdout` → `upliftWeight = 1.0` → rank is **exactly
  ADR-0130**. Cold start is therefore the v0 heuristic, by construction.
- **`lift_reversed` is a guardrail, not a rank weight.** A stable reversed segment
  means outreach may be *hurting*; the system surfaces an alert and (operator-
  gated) stops outreach to that segment. It is never used to rank prospects into
  oblivion silently.
- Segment key starts at `reason` (3 segments → clears 200/arm soonest), switchable
  to `product_channel` as volume allows — two-way, because §3.1 logs every
  dimension.
- A multi-reason `any` audience resolves as ONE ranked query spanning the union
  of its reasons — weights enter as a parameter-bound SQL `CASE` over the sparse
  per-segment map, unearned segments fall through to 1.0, the customerId
  tie-break is untouched. A composite rank can only reorder inside one ordered
  list; the resolver's previous first-leaf-only read silently dropped every
  reason past the first and is corrected as of M1 (disclosed in register §69).

---

## 4. Data and consistency boundaries

| Store | Role | Authority |
| --- | --- | --- |
| `signal_holdout_assignments` | the experiment record | **authoritative**, append-only, immutable once written |
| `signal_customer_holdings` | per-customer held lines | authoritative, forward-only |
| `dist_quote_requests` | conversion ground truth | DIST-owned; read for outcome only |
| `axis_policies` | policy facts | AXIS-owned; reached **via events**, never read |
| segment readouts | uplift per segment | **derived** (recomputed from assignments + conversions; cacheable) |
| rank weights | ordering | **derived** (computed per sweep) |

**Transaction edge.** The assignment write is ordered so a later send failure
does **not** roll it back (ITT: assignment ≠ delivery). Concretely: in
`recipientsFor`, after the member loop resolves arm + disposition for every
member, the rows are batch-inserted (chunked under D1's parameter limit, after
the loop and **before** the return, outside any send transaction, following the
lookalike chunked-insert precedent). The log records the *eligibility decision*
— `eligible` for a member who reached the send set — not the delivery outcome:
whether the send loop actually dispatched (`sent`) or the per-tick cap deferred
them (`skipped_cap`) lives in `signal_outreach`, is derivable, and is never
written back here, so neither a send failure nor a cap change can corrupt the
counterfactual.

**Eventual consistency.** Conversions arrive later via `axis.policy.issued`; the
readout joins assignments to conversions **at read time over a window** — no
synchronous linkage required. The lead→bind attribution that today runs unbounded
(`onLeadConverted`, no time window) is **bounded to `CREDIT_WINDOW_MS = 14d`**
(already defined for responses, `signal-responses.ts:14`) so "conversion
attributable to this assignment" is a defined window, not all history.

---

## 5. Failure modes and blast radius (slow / garbage / gone)

| Dependency | Failure | Handling | Blast radius |
| --- | --- | --- | --- |
| `segmentIncrementalityFor` | slow | computed per sweep + cached, never per recipient; on timeout → `upliftWeight=1` | one tenant's rank degrades to ADR-0130 |
| assignment log | empty (new/just-deployed) | all segments `no_holdout`/`underpowered` → rank = ADR-0130 | none; graceful |
| `holdoutBps` config | changed mid-window | rows versioned by `holdout_bps`+`salt_version`; readout filters to a consistent study, never mixes arms | history stays valid |
| segment cell | 0 conversions / thin | `incrementalityReadout` returns `no_demand`/`underpowered` (estimator guards divide-by-zero) | none |
| segment cell | stable `lift_reversed` | **guardrail alert**; operator-gated stop; never a negative weight | surfaced, not silent |
| write volume | 5000-member audience × 5-min sweep | retention window (§6) + segment index; only members reaching the holdout check get `arm` rows | bounded storage |
| cross-tenant | — | every query `tenant_id`-scoped | tenant A cannot touch B |
| targeting feedback | ranking on uplift changes who is treated | hash holdout is feature-independent → control stays a valid random counterfactual under any policy | **none — this is the soundness property** |

---

## 6. Migration path — expand → migrate → contract (no big-bang cutover)

**EXPAND (build now; degrades gracefully; rank unchanged until data exists).**
- **E1 — fix the dead readout.** Route reads `holdoutBps` from
  `moduleSettings(ctx.policy,"signal").settings` server-side (like the sender),
  not only the query param; fix the stale `signal.shared.ts:182-197` mirror type
  to `{eligible, converted, ratePct}`. Revives an existing causal feature.
- **E2 — `signal_holdout_assignments`** (migration) + write in `recipientsFor`
  for every member reaching the holdout check (arm + disposition + dims + bps +
  saltVersion), batched in one txn before sends.
- **E3 — `segmentIncrementalityFor`** + `GET /v1/signal/incrementality/readout?segment=`
  (perm `signal:spend:read`). Returns `underpowered`/`no_holdout` until E2 fills.
- **E4 — wallet.** `signal_customer_holdings` (migration) + consume
  `axis.policy.issued` holdings (`signal-prospects.ts:223-226`) + `orbit.renewal.due`
  `productId` + group-bind `productId`/`channelId`. Forward-only. Whitespace
  sizing per §3.4.

**MIGRATE (gated per segment on data; behind the existing rank).**
- **M1 —** once a segment leaves `underpowered` (both arms ≥ 200) **and** z clears
  1.96 (`lift_proven`), blend `upliftWeight` into the `audienceMemberIds` rank;
  below that, `prior × value` unchanged. Per-segment, independently gated.

**CONTRACT (data-rich; much later).**
- **C1 —** for a segment stable (same sign, z>1.96) across three consecutive
  30-day windows, retire the decayed hand-set prior; optionally fit a
  propensity/uplift model on the accumulated log. Out of scope for this build.

Each step is independently deployable and reversible: until M1 fires for a
segment, the system **is** ADR-0130. There is no flag day.

---

## 7. Reversibility (one-way vs two-way doors)

**One-way (spend the risk budget; review hard):** `signal_holdout_assignments`
schema (dimension columns decide what future re-segmentation can do);
`signal_customer_holdings` schema; the two event-payload additions (cross-module
contracts); the arm-vs-disposition taxonomy and the ITT definition.

**Two-way (decide fast; changeable behind the log):** segment key
(`reason`/`product_channel`); shrink constant `k`; the `[0.5,2]` clamps; the
attribution window; retention window; cache TTL.

---

## 8. Revisit triggers (numbers)

- Switch a segment prior → measured uplift the moment its verdict leaves
  `underpowered` (both arms ≥ 200 eligible) **and** z > 1.96.
- Retire the decayed prior for a segment after its uplift verdict is stable (same
  sign, z > 1.96) across **three consecutive 30-day windows**.
- Reconsider an absolute wallet baseline only if SCOUT emits a per-line premium
  **in money** on an event, or a tenant-set benchmark surface gains a writer.
- Revisit the segment key if a `reason` segment stays permanently underpowered
  while its `product_channel` split clears the floor (or vice versa).
- Retention: default **180 days** on `signal_holdout_assignments`; revisit if
  segment windows need longer history to clear 200/arm.

---

## 9. Anti-pattern guard (per `architecture-design`)

- **No single-impl abstraction:** `segmentIncrementalityFor` has two real
  consumers (the rank + the readout route).
- **No unmeasured scale:** bounded by audience cap (5000), sweep interval (5 min),
  retention (180d); write volume stated in §1/§5.
- **No contractless boxes:** every boundary has a typed contract (§3).
- **No unbounded retry:** lead→bind attribution windowed to 14d (§4).
- **No happy-path-only:** empty log, thin segment, `holdoutBps` drift,
  `lift_reversed`, garbage all specified (§5).
- **No big-bang cutover:** expand→migrate→contract; rank **is** ADR-0130 until
  data supports otherwise (§6).

---

## 10. Verification bar (when built)

`pnpm -r exec tsc --noEmit` exit 0; `pnpm lint` exit 0;
`pnpm exec turbo run test --concurrency=2 --output-logs=full` all green (new
failure-first tests: assignment log written for treated **and** held-out members
with correct arm/disposition; `segmentIncrementalityFor` returns `underpowered`
below 200/arm and `lift_proven` above with a seeded 2×2; `holdoutBps` drift does
not corrupt a prior window; holdings ledger accumulates from `axis.policy.issued`
forward-only; whitespace excludes held lines; rank degrades to ADR-0130 when the
log is empty; the E1 readout fix returns a real verdict not `no_holdout`);
migration round-trips; SDK regenerated if a column is added; two consecutive
`pnpm exec playwright test --workers=1` runs green.
