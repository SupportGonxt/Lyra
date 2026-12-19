# Module Spec — LYRA SIGNAL (AI Marketing)

"Spend follows signal." SIGNAL is a closed-loop growth engine: it generates
compliant creative at volume, scores audiences on bind-probability and LTV
(not clicks), moves budget daily, and owns the emerging AI-answer-engine
channel. Standalone-sellable to any growth team.

## 1. Personas

Growth Lead · Performance Marketer · Content/Brand Marketer · Compliance
Reviewer · SIGNAL Module Admin · Developer (pixel/feeds).

## 2. Capabilities

### 2.1 Creative studio (generative, governed)
- Briefs → multi-variant generation: ad copy, landing pages (blocks rendered by
  apps/web hosted-pages engine), emails, WhatsApp templates, video scripts —
  Arabic + English natively (not translated afterthoughts; separate prompts,
  cultural review lane).
- Brand kit enforcement: tenant tokens, banned-claims list, mandatory
  disclosures per product line auto-appended.
- **Compliance pre-flight**: every creative passes a claims classifier tuned to
  CBUAE marketing/telemarketing rules + tenant legal phrases; hard-block list,
  soft-flag lane to human Compliance Reviewer; nothing publishes unchecked.
  A fourth lane checks the **figures**: `verifyMaterialClaims` takes every
  percentage and amount in the copy and fails any the brief did not supply, so
  "save 40%" cannot be invented by the model and publish. It is deliberately
  narrower than full groundedness — a step count and a list index are not
  claims, and a gate that blocks them is a gate the copywriter routes around.
  A failure flags rather than blocks: the draft persists with an
  `ungrounded_figure` finding and waits for a human.
- Asset versioning, rights metadata, performance annotations feeding back into
  generation ("winning-pattern memory" per tenant).

### 2.2 Audience & LTV intelligence
- Audience builder over the consent-aware spine (rule tree + lookalike
  scoring); size/reach estimator; suppression lists always applied
  (recent purchasers, do-not-contact, complainers).
- **Lookalikes** (ADR-0113, SIG-028). A seed audience is expanded into its
  top-N most similar customers. Similarity is share-weighted overlap on the
  domain pack's targetable axes, not an embedding, so SIG-034 can be proved.
  Only people who consented to marketing and profiling are scored, and
  suppression always applies. The new audience's `consentPurposes` is the
  strictest basis its members share. It cannot be edited, and it is
  re-checked against current consent at send time. Pushing a seed to an ad
  platform's own lookalike is not built yet; ADR-0113 sets its consent rule.
- Bind-probability + predicted-LTV models score prospects; value-based bidding
  exports to ad platforms (Google/Meta APIs via connectors; TikTok v1.1).
- **Value per segment** (SIG-037, `GET /v1/signal/segments/value`). Segments
  ranked by expected value per request, not by volume or conversion rate alone.
  EV needs a cost per request, so without a configured CAC the ranking returns
  `evRanked: false`, every `evPerRequestMinor` null and `no_cac` in
  `incomplete`. A segment that appears free always wins; a ranking built on a
  missing input is an artefact of the gap, not a finding.
- **Demand direction** (SIG-036, `GET /v1/signal/demand/forward`). Where demand
  is heading, read from leading indicators — renewal retention, quote hit rate,
  panel response rate, quote-to-bind rate — rather than from issues, which only
  report what has already been sold. Each signal carries the observations it
  was read from and a statement with its basis in it. A move under 2% is
  reported flat; the direction is a description of the past, never a forecast.
- **Demand tab** (`/signal/demand`, permission `signal:spend:read`). One screen
  for the two questions the spend-led views cannot answer: what the panel would
  not price, and whether outreach caused anything. Read-only on purpose — a
  screen that could edit the holdout share would let someone widen the study
  after seeing the numbers. The lift figure is verdict-first: a readout that
  says `no_holdout` renders no percentage even if one arrives in the payload,
  because the verdict is the part computed against the arms. A thin cell still
  appears, marked withheld, rather than being dropped: dropping erases a real
  gap, printing its reasons describes the people behind them.
- **Latent demand** (SIG-061, `GET /v1/signal/demand/latent`). The quotes the
  panel would not price — a request every provider declined, referred or timed
  out is a product-market gap rather than a funnel problem, and only this view
  separates them. Cells are `(product, channel)` and sit above the k-anonymity
  floor; each carries the providers' own decline wording, so "we don't write
  that risk" is distinguishable from "the integration broke". A caller may raise
  the floor, never lower it.
- **Coverage table** (SIG-060, `POST /v1/signal/creatives/coverage-table`). The
  one creative the simulated panel rewarded for honesty: the same disclosure read
  early and structurally beat it in a footnote, which objectors read as
  concealment. It is a compliance artefact, so refusal is all-or-nothing — a row
  with no clause, schedule or publication behind it refuses the whole table
  (422, unsourced rows named) rather than rendering the sourced rows and
  silently dropping the rest, because a table that loses one row shows a policy
  narrower or wider than the wording and nobody downstream can tell which row
  went missing. Exclusions are listed as prominently as inclusions; a table of
  only what is covered is a half-truth even when every row is true. Arabic and
  English are rendered natively (`ما تشمله الوثيقة` / `What is covered`), never
  translated. This renderer existed and was tested in both locales with no
  caller able to reach it — the fourth item in this module found built,
  documented and unreachable.
- **Incrementality** (SIG-059, `GET /v1/signal/incrementality/readout`). The
  one claim a lead-gen business cannot make. A share of the demand pool is held
  out of outreach, and the readout compares the two arms intention-to-treat —
  everyone who asked for a quote in the window, split by the assignment
  function, not by who a message reached. Counting only people the sender chose
  to contact would compare targeting against targeting and call it lift.
  Assignment is a hash of tenant salt and customer id: deterministic, so the exclusion at send time and the readout cannot drift, and
  a redeploy does not reshuffle the control group. ADR-0131 now also *records*
  each assignment (append-only `signal_holdout_assignments`: arm, eligibility
  disposition, segment dims, and the `holdoutBps`/salt in force at decision
  time), so the readout slices **per segment** without re-deriving the hash and
  the counterfactual survives a change of send policy — the hash stays the source
  of truth, the log records it. The study is **off unless a
  tenant configures `holdoutBps`** — silently withholding a tenth of every
  audience is a change the sender could not distinguish from a delivery bug —
  and is capped at half, because a majority-control study measures the absence
  of the product. A verdict is stated only at 200 eligible per arm (a
  disclosure floor, not a model parameter) and only when a two-proportion
  z-test clears 1.96; below either, the answer is `underpowered` with
  `neededPerArm`, never "no effect". Harm is reported as `lift_reversed`: an
  outreach programme that suppresses conversion is a finding to act on, not an
  embarrassment to round away. Scope is owned outreach only: there is no
  custom-audience sync to withhold from, so a holdout member may still see an ad
  and the lift understates the whole-marketing effect rather than measuring it.
- Marketing at three scales (ADR-0091). **Prospects** are identified people
  other modules reported, by event: a lapsed comparison (`quote_expired`), a
  renewal at churn risk (`churn_risk`, left to ORBIT's journeys), a customer
  holding no contract (`no_policy`). **Niche** audiences name a reason and a
  score floor; **broad** plans argue from the counts; an **individual** draft
  is written from that person's one reason and gated by `checkOutreachDraft`.
  **Responses** (`signal_responses`) record the send, delivered/read receipts,
  replies, binds and opt-outs against the campaign, the audience and the
  person at once. A prospect's prior **decays**: half of it every 90 days from
  the fact it rests on, recomputed on the cron before the acquisition sweep
  reads the score. A score is a judgement about present intent, and one from
  two years ago outranking every fresh lead is a ranking the evidence cannot
  carry. `churn_risk` is never decayed — that is ORBIT's model on its own time
  base, and running it through a half-life here would invent a model SIGNAL
  does not have. A prospect's **value** is sized the same way its score is
  earned — from the fact that raised it (ADR-0130). The event carries the
  money: a lapsed shop's best premium (`dist.quote.expired`), a churning
  policy's premium (`orbit.renewal.due`), into `est_annual_premium_minor`; a
  fact that carried no money leaves the prospect honestly **unsized** rather
  than guessed at, and `valueBasis` in the evidence says which. The sweep sends
  up to a cap per tick, so the order is the targeting: prospects rank by intent
  × value — the score weighted by the sized premium against the tenant's
  median, clamped to 0.5–2× so one huge estimate cannot starve everyone else
  and an unsized need is neither helped nor hurt by the missing figure. Since
  ADR-0131 M1 a third factor joins when — and only when — it is earned:
  × upliftWeight per reason segment, exactly 1.0 until that segment is
  `lift_proven` with both arms at the 200 floor (so a cold start ranks exactly
  as above), clamped to 0.5–2× and shrunk by its own evidence weight, and
  never negative — a reversed segment is an operator alert on the demand tab,
  not a silent demotion.

### 2.3 Budget autopilot
- Daily loop: marginal CAC/LTV per channel×campaign → reallocation proposals;
  within tenant-set bounds executes automatically, beyond bounds requests
  approval; every move logged with reasoning (`signal_budget_moves`).
- Anomaly guard: spend spike / tracking breakage auto-pauses and alerts.

### 2.4 SEO + AEO command
- Content units structured for answer engines: query-cluster pages with
  schema.org, citations, freshness SLAs; AEO monitor samples major AI
  assistants for target queries and logs citation share (`signal_aeo_pages`).
- Technical SEO watcher (Workers cron + Browser Rendering): CWV, index status,
  hreflang ar/en, cannibalisation alerts.

### 2.5 Experiments & attribution
- Experiment registry (hypothesis → variant → metric → conclusion) with
  sequential testing math; nothing "wins" by eyeball.
- Attribution: server-side event collection (first-party pixel via Worker),
  touch stitching to bind events from AXIS; reported as contribution ranges,
  not false precision.

## 3. Agents & automations

| Agent | Trigger | Tier | Consequential? |
|---|---|---|---|
| Creative Generator | brief submitted | standard | no (drafts) |
| Compliance Pre-flight | creative saved | fast | blocks publish |
| Budget Autopilot | daily 06:00 | reasoning | moves within bounds |
| AEO Monitor | weekly | standard | no |
| SEO Watcher | daily | fast | no |
| Experiment Analyst | data threshold | reasoning | no (recommends) |

## 4. Screens

1. **Growth Cockpit** — CAC/LTV by channel, budget map (sankey money→binds),
   autopilot feed ("moved AED 8k from Meta-Motor to Google-Health: +12% mLTV"),
   approve/undo strip.
2. **Creative Studio** — brief composer, variant gallery with compliance
   badges, side-by-side ar/en, performance overlays, one-click to channels.
3. **Audiences** — builder canvas, size dial, overlap matrix, suppression
   panel (always visible).
4. **Experiments** — registry table + detail with sequential-test chart.
5. **AEO Board** — query clusters, citation share trend, content freshness
   queue.
6. **SIGNAL Admin** — brand kit & banned claims, channel connections (OAuth),
   budget bounds & approval thresholds, disclosure templates per line,
   suppression sources, UTM schema.
7. **SIGNAL Dev** — pixel/tag setup & debugger, feed endpoints (catalog),
   webhook tester, sandbox ad-platform mocks, API keys.

Mobile: cockpit summary, approve budget moves & flagged creatives, experiment
result alerts.

## 5. Self-contained toolset

Creative generation + review lanes · hosted landing-page engine · audience
builder + exports · experiment math · attribution collection · connector
framework (Google, Meta built-in) · report scheduler. Runs standalone with
core spine; without AXIS bind events, attribution falls back to
tenant-configured conversion webhooks.

## 6. Data / API / Events

Tables `signal_*` · routes `/v1/signal/*` · emits `signal.campaign.*`,
`signal.experiment.concluded`, `signal.budget.moved`,
`signal.creative.flagged`; consumes `axis.policy.issued` (conversions),
`orbit.renewal.accepted` (retention campaigns), `core.consent.updated`
(instant suppression), and for prospects and responses (ADR-0091)
`dist.quote.expired`, `orbit.renewal.due`, `core.customers.created`,
`orbit.message.status`, `orbit.message.received`.

## 7. KPIs

Blended CAC trend · creative test velocity (variants/week) · compliance flag
rate & time-to-review · autopilot uplift vs frozen-budget holdout · AEO
citation share on top-20 queries · experiment throughput & win rate.

## 8. Acceptance criteria (v1)

- Brief → 20 compliant ar/en variants → publish to Meta+Google in < 1 hour
  with human review only at the flag lane.
- Budget autopilot runs 14 consecutive days against a holdout with full move
  logs and one-click global pause.
- Consent update propagates to suppression across live campaigns < 15 min.
