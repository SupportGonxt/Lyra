import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { eq } from "drizzle-orm";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PolicyJson, EntitlementsJson, schema } from "@lyra/db";
import { permissionsForRole, holdoutSalt, isHeldOut, type Actor, type Ctx } from "@lyra/core";
import { Gateway, makeStub } from "@lyra/model-gateway";
import { acquisitionCampaigns, audienceMemberIds, audienceRuleProblem, inQuietHours, onLeadConverted, recipientsFor, runAcquisitionSweep, upliftWeightsByReason } from "./signal-outreach.js";
import { recordTouch } from "./signal-attribution.js";
import { BY_MODULE } from "../resources.js";

// The provider is the only thing faked: a first contact runs the real inline
// path (connector, identity, conversation, consent gate, write-after-send).
const sentTo: string[] = [];
vi.mock("./orbit-channel-adapters.js", () => ({
  adapterFor: () => ({
    provider: "fake",
    transport: "whatsapp",
    consentChannel: "whatsapp",
    send: async (out: { to: string }) => {
      sentTo.push(out.to);
      return { externalRef: `wamid.${out.to}` };
    }
  })
}));

// The send half of the publish loop. These tests pin the three guarantees the
// rest of the loop stands on: nothing is sent without consent AND approval,
// every send writes the lead touch the bind loop-back credits, and a converted
// outreach row is stamped with the policy that closed it — the cockpit's
// "SIGNAL bought this customer" proof.

const MIGRATIONS = join(import.meta.dirname, "..", "..", "..", "..", "packages", "db", "migrations");

function statements(): string[] {
  return readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .flatMap((f) => readFileSync(join(MIGRATIONS, f), "utf8").split("--> statement-breakpoint"))
    .map((s) => s.trim())
    .filter(Boolean);
}

let client: Client;
let ctx: Ctx;

function actor(): Actor {
  return {
    kind: "system",
    id: "scheduler",
    tenantId: "t_1",
    grants: [{ roleKey: "tenant.admin", permissions: permissionsForRole("tenant.admin") }]
  };
}

async function makeCtx(
  now = Date.parse("2026-08-20T12:00:00Z"),
  opts: { timezone?: string } = {}
): Promise<Ctx> {
  return {
    db: drizzle(client) as unknown as Ctx["db"],
    tenantId: "t_1",
    actor: actor(),
    requestId: "req_1",
    now,
    locale: "en",
    policy: PolicyJson.parse({ autoApprove: ["signal.outreach_send"], timezone: opts.timezone }),
    entitlements: EntitlementsJson.parse({})
  };
}

/** Seed one live acq campaign + an audience of one consenting WhatsApp member. */
let seedN = 0;
async function seedCampaign(opts: { state?: string; objective?: string; marketing?: boolean; whatsapp?: boolean } = {}): Promise<string> {
  const now = ctx.now;
  const n = ++seedN;
  const audienceId = `aud_${n}`;
  await ctx.db.insert(schema.signalAudiences).values({
    id: audienceId,
    tenantId: "t_1",
    name: "Test pool",
    definitionJson: JSON.stringify({ all: [{ field: "tagsJson", op: "contains", value: "prospect" }] }),
    refreshPolicy: "manual",
    consentPurposes: "marketing",
    createdBy: "user:1",
    createdAt: now,
    updatedAt: now
  });
  const campaignId = `cmp_${n}`;
  const customerId = `cus_${n}`;
  await ctx.db.insert(schema.signalCampaigns).values({
    id: campaignId,
    tenantId: "t_1",
    name: "Motor — always-on search",
    objective: opts.objective ?? "acq",
    audienceId,
    channelsJson: JSON.stringify(["whatsapp"]),
    budgetJson: JSON.stringify({ currency: "AED" }),
    state: opts.state ?? "live",
    autonomyLevel: "act_with_approval",
    ownerRef: "user:1",
    createdAt: now,
    updatedAt: now
  });
  await ctx.db.insert(schema.customers).values({
    id: customerId,
    tenantId: "t_1",
    nameJson: JSON.stringify("Amina Al Farsi"),
    emailsJson: JSON.stringify(["amina@test.example"]),
    tagsJson: JSON.stringify(["prospect"]),
    locale: "en",
    createdAt: now,
    updatedAt: now
  });
  await ctx.db.insert(schema.consents).values({
    id: `con_${n}`,
    tenantId: "t_1",
    customerId,
    purposesJson: JSON.stringify({ marketing: opts.marketing ?? true }),
    channelOptinsJson: JSON.stringify({ email: false, sms: false, whatsapp: opts.whatsapp ?? true, voice: false, push: false }),
    source: "portal",
    ts: now
  });
  // The winning creative the sweep personalises.
  await ctx.db.insert(schema.signalCreatives).values({
    id: `crv_${n}`,
    tenantId: "t_1",
    campaignId,
    kind: "social",
    locale: "en",
    contentRef: "Get covered in minutes, built for your family.",
    complianceStatus: "passed",
    generatedBy: "human",
    createdAt: now,
    updatedAt: now
  });
  return campaignId;
}

const stubGateway = () =>
  new Gateway({
    env: {},
    providers: {
      "workers-ai": makeStub({ replies: ["A quick note for you — cover in minutes."] }),
      anthropic: makeStub({ replies: ["A quick note for you — cover in minutes."] }),
      "openai-compat": makeStub({ replies: ["A quick note for you — cover in minutes."] })
    }
  });

beforeEach(async () => {
  seedN = 0;
  client = createClient({ url: ":memory:" });
  for (const sql of statements()) await client.execute(sql);
  ctx = await makeCtx();
});

describe("inQuietHours", () => {
  it("flags 20:00-07:59 local and passes the working day", () => {
    // 12:00 UTC = 16:00 Dubai → awake.
    expect(inQuietHours(Date.parse("2026-08-20T12:00:00Z"), "Asia/Dubai")).toBe(false);
    // 17:00 UTC = 21:00 Dubai → quiet.
    expect(inQuietHours(Date.parse("2026-08-20T17:00:00Z"), "Asia/Dubai")).toBe(true);
    // 04:00 UTC = 08:00 Dubai → exactly 8, awake.
    expect(inQuietHours(Date.parse("2026-08-20T04:00:00Z"), "Asia/Dubai")).toBe(false);
  });

  it("falls back to UTC for an unknown zone rather than throwing", () => {
    expect(() => inQuietHours(Date.parse("2026-08-20T21:00:00Z"), "Not/AZone")).not.toThrow();
  });
});

describe("first contact (ADR-0093)", () => {
  // Outreach could only reach someone who had already written in: delivery
  // needed a conversation the prospect opened. A marketer's whole job is the
  // person who has not written yet.
  it("opens the identity and conversation itself, and sends to a consented prospect who never wrote in", async () => {
    await seedCampaign();
    await ctx.db.update(schema.customers).set({ phonesJson: JSON.stringify(["+971 50 000 0001"]) }).where(eq(schema.customers.id, "cus_1"));
    await ctx.db.insert(schema.orbitChannelConnectors).values({
      id: "ccn_1", tenantId: "t_1", label: "WhatsApp", transport: "whatsapp", provider: "fake", status: "active",
      configJson: "{}", secretsJson: "{}", createdAt: ctx.now, updatedAt: ctx.now
    } as never);
    sentTo.length = 0;

    // The key arrives the way production passes it — never on the ctx, which
    // `ctxFor` does not give one (the fixture used to supply what prod lacked).
    const outcome = await runAcquisitionSweep(ctx, stubGateway(), { env: { FIELD_KEY: "test-key" } });
    expect(outcome.sent).toBe(1);
    expect(sentTo).toEqual(["971500000001"]);
    const [identity] = await ctx.db.select().from(schema.orbitChannelIdentities);
    expect(identity).toMatchObject({ connectorId: "ccn_1", handle: "971500000001", customerId: "cus_1" });
    const [conversation] = await ctx.db.select().from(schema.orbitConversations);
    expect(conversation).toMatchObject({ customerId: "cus_1", connectorId: "ccn_1", externalRef: "971500000001" });
    const [row] = await ctx.db.select().from(schema.signalOutreach);
    expect(row).toMatchObject({ state: "sent", conversationId: conversation!.id });
  });

  it("fails honestly when the person has no address on that channel", async () => {
    await seedCampaign();
    await ctx.db.insert(schema.orbitChannelConnectors).values({
      id: "ccn_1", tenantId: "t_1", label: "WhatsApp", transport: "whatsapp", provider: "fake", status: "active",
      configJson: "{}", secretsJson: "{}", createdAt: ctx.now, updatedAt: ctx.now
    } as never);
    const outcome = await runAcquisitionSweep(ctx, stubGateway(), { env: { FIELD_KEY: "test-key" } });
    expect(outcome.sent).toBe(0);
    expect((await ctx.db.select().from(schema.signalOutreach))[0]!.state).toBe("failed");
    expect(await ctx.db.select().from(schema.orbitConversations)).toEqual([]);
  });
});

describe("runAcquisitionSweep", () => {
  it("drafts, sends and records the lead touch that closes the loop", async () => {
    const campaignId = await seedCampaign();
    const delivered: string[] = [];
    const outcome = await runAcquisitionSweep(ctx, stubGateway(), {
      deliver: async (channel, to) => {
        delivered.push(`${channel}:${to}`);
        return "wamid.test";
      }
    });
    expect(outcome.sent).toBe(1);

    const [row] = await ctx.db.select().from(schema.signalOutreach);
    expect(row?.state).toBe("sent");
    expect(row?.channel).toBe("whatsapp");
    expect(row?.externalRef).toBe("wamid.test");

    // THE LOOP: the lead touch exists, carrying campaign + channel — the row
    // onBindIssued credits a bind to.
    const touches = await ctx.db.select().from(schema.signalAttributionEvents);
    expect(touches).toHaveLength(1);
    expect(touches[0]).toMatchObject({ touchType: "lead", channel: "whatsapp", campaignId, customerId: "cus_1" });
    expect(delivered[0]).toContain("cus_1");
  });

  it("never sends without marketing consent — suppression is normal, not error", async () => {
    await seedCampaign({ marketing: false });
    const outcome = await runAcquisitionSweep(ctx, stubGateway(), { deliver: async () => "x" });
    expect(outcome.sent).toBe(0);
    expect(await ctx.db.select().from(schema.signalOutreach)).toHaveLength(0);
    expect(await ctx.db.select().from(schema.signalAttributionEvents)).toHaveLength(0);
  });

  it("skips members whose only opt-in channels are not outreach channels", async () => {
    await seedCampaign({ whatsapp: false });
    const outcome = await runAcquisitionSweep(ctx, stubGateway(), { deliver: async () => "x" });
    expect(outcome.sent).toBe(0);
  });

  it("respects the cross-campaign weekly frequency cap", async () => {
    await seedCampaign();
    // Two sends already this week for this customer (as if another campaign sent them).
    await ctx.db.insert(schema.signalOutreach).values([
      { id: "otr_a", tenantId: "t_1", campaignId: "cmp_other", customerId: "cus_1", channel: "email", locale: "en", text: "x", state: "sent", approvedBy: "auto", aiAuditId: null, ts: ctx.now - DAY },
      { id: "otr_b", tenantId: "t_1", campaignId: "cmp_other2", customerId: "cus_1", channel: "sms", locale: "en", text: "x", state: "sent", approvedBy: "auto", aiAuditId: null, ts: ctx.now - 2 * DAY }
    ]);
    const outcome = await runAcquisitionSweep(ctx, stubGateway(), { deliver: async () => "x" });
    expect(outcome.sent).toBe(0);
  });

  it("does not run during quiet hours", async () => {
    await seedCampaign();
    // 17:30 UTC = 21:30 Dubai — inside the 20:00-08:00 window. The sweep
    // returns before counting anything: the message waits for an awake tick.
    ctx = await makeCtx(Date.parse("2026-08-20T17:30:00Z"), { timezone: "Asia/Dubai" });
    const outcome = await runAcquisitionSweep(ctx, stubGateway(), { deliver: async () => "x" });
    expect(outcome.sent).toBe(0);
    expect(await ctx.db.select().from(schema.signalOutreach)).toHaveLength(0);
  });

  it("ignores campaigns that are not live acquisitions", async () => {
    await seedCampaign({ state: "paused" });
    const outcome = await runAcquisitionSweep(ctx, stubGateway(), { deliver: async () => "x" });
    expect(outcome.sent).toBe(0);
  });

  it("ignores non-acquisition objectives — renewal belongs to ORBIT", async () => {
    await seedCampaign({ objective: "renewal" });
    const outcome = await runAcquisitionSweep(ctx, stubGateway(), { deliver: async () => "x" });
    expect(outcome.sent).toBe(0);
  });

  it("records failed delivery honestly instead of pretending", async () => {
    await seedCampaign();
    const outcome = await runAcquisitionSweep(ctx, stubGateway(), { deliver: async () => null });
    expect(outcome.sent).toBe(0);
    const [row] = await ctx.db.select().from(schema.signalOutreach);
    expect(row?.state).toBe("failed");
    // No delivery, no lead credit — attribution you cannot trust is worse than none.
    expect(await ctx.db.select().from(schema.signalAttributionEvents)).toHaveLength(0);
  });
});

describe("onLeadConverted", () => {
  it("stamps the outreach row converted with the policy ref and emits the close", async () => {
    const campaignId = await seedCampaign();
    await recordTouch(ctx, { touchType: "lead", channel: "whatsapp", campaignId, customerId: "cus_1" });
    await ctx.db.insert(schema.signalOutreach).values({
      id: "otr_1",
      tenantId: "t_1",
      campaignId,
      customerId: "cus_1",
      channel: "whatsapp",
      locale: "en",
      text: "hello",
      state: "sent",
      approvedBy: "auto",
      aiAuditId: null,
      ts: ctx.now
    });

    expect(await onLeadConverted(ctx, "cus_1", "pol_9")).toBe(true);
    const [row] = await ctx.db.select().from(schema.signalOutreach).where(eq(schema.signalOutreach.id, "otr_1"));
    expect(row?.state).toBe("converted");
    expect(row?.convertedRef).toBe("pol_9");
    // ADR-0091: the bind is a response on the send, at every scale.
    const responses = await ctx.db.select().from(schema.signalResponses);
    expect(responses.map((r) => [r.kind, r.outreachId, r.ref])).toEqual([["bind", "otr_1", "pol_9"]]);
  });

  it("returns false when no outreach send exists — organic binds get no credit", async () => {
    const campaignId = await seedCampaign();
    await recordTouch(ctx, { touchType: "lead", channel: "whatsapp", campaignId, customerId: "cus_1" });
    expect(await onLeadConverted(ctx, "cus_1", "pol_9")).toBe(false);
  });

  it("credits a bind inside the 14d window — 13d behaves exactly as before", async () => {
    const campaignId = await seedCampaign();
    const ts = ctx.now - 13 * 86_400_000;
    await ctx.db.insert(schema.signalAttributionEvents).values({
      id: "ate_13d",
      tenantId: "t_1",
      customerId: "cus_1",
      touchType: "lead",
      channel: "whatsapp",
      campaignId,
      ts
    });
    await ctx.db.insert(schema.signalOutreach).values({
      id: "otr_13d",
      tenantId: "t_1",
      campaignId,
      customerId: "cus_1",
      channel: "whatsapp",
      locale: "en",
      text: "hello",
      state: "sent",
      approvedBy: "auto",
      aiAuditId: null,
      ts
    });

    expect(await onLeadConverted(ctx, "cus_1", "pol_9")).toBe(true);
    const [row] = await ctx.db.select().from(schema.signalOutreach).where(eq(schema.signalOutreach.id, "otr_13d"));
    expect(row?.state).toBe("converted");
    expect(row?.convertedRef).toBe("pol_9");
  });

  it("no credit for a stale lead — a bind 15d after the lead is not about that send", async () => {
    const campaignId = await seedCampaign();
    const ts = ctx.now - 15 * 86_400_000;
    await ctx.db.insert(schema.signalAttributionEvents).values({
      id: "ate_15d",
      tenantId: "t_1",
      customerId: "cus_1",
      touchType: "lead",
      channel: "whatsapp",
      campaignId,
      ts
    });
    await ctx.db.insert(schema.signalOutreach).values({
      id: "otr_15d",
      tenantId: "t_1",
      campaignId,
      customerId: "cus_1",
      channel: "whatsapp",
      locale: "en",
      text: "hello",
      state: "sent",
      approvedBy: "auto",
      aiAuditId: null,
      ts
    });

    expect(await onLeadConverted(ctx, "cus_1", "pol_9")).toBe(false);
    const [row] = await ctx.db.select().from(schema.signalOutreach).where(eq(schema.signalOutreach.id, "otr_15d"));
    expect(row?.state).toBe("sent");
    expect(row?.convertedRef).toBeNull();
    // A stale attribution leaves no trace: no bind response, no closed event.
    expect(await ctx.db.select().from(schema.signalResponses)).toHaveLength(0);
  });

  it("boundary: exactly 14d still credits (gte, mirroring recentSend); a tick past does not", async () => {
    const campaignId = await seedCampaign();
    const edge = ctx.now - 14 * 86_400_000; // exactly CREDIT_WINDOW_MS before the bind
    await ctx.db.insert(schema.signalAttributionEvents).values({
      id: "ate_14d",
      tenantId: "t_1",
      customerId: "cus_1",
      touchType: "lead",
      channel: "whatsapp",
      campaignId,
      ts: edge
    });
    await ctx.db.insert(schema.signalOutreach).values({
      id: "otr_14d",
      tenantId: "t_1",
      campaignId,
      customerId: "cus_1",
      channel: "whatsapp",
      locale: "en",
      text: "hello",
      state: "sent",
      approvedBy: "auto",
      aiAuditId: null,
      ts: edge
    });
    expect(await onLeadConverted(ctx, "cus_1", "pol_9")).toBe(true);

    // One millisecond past the window: same shape, no credit. cus_2 needs no
    // seeded row — onLeadConverted reads only the attribution + outreach tables.
    const past = edge - 1;
    await ctx.db.insert(schema.signalAttributionEvents).values({
      id: "ate_14d1ms",
      tenantId: "t_1",
      customerId: "cus_2",
      touchType: "lead",
      channel: "whatsapp",
      campaignId,
      ts: past
    });
    await ctx.db.insert(schema.signalOutreach).values({
      id: "otr_14d1ms",
      tenantId: "t_1",
      campaignId,
      customerId: "cus_2",
      channel: "whatsapp",
      locale: "en",
      text: "hello",
      state: "sent",
      approvedBy: "auto",
      aiAuditId: null,
      ts: past
    });
    expect(await onLeadConverted(ctx, "cus_2", "pol_9")).toBe(false);
  });
});

describe("acquisitionCampaigns", () => {
  it("lists only live acq campaigns", async () => {
    await seedCampaign();
    await seedCampaign({ state: "paused" });
    await seedCampaign({ objective: "xsell" });
    const list = await acquisitionCampaigns(ctx);
    expect(list).toHaveLength(1);
    expect(list.map((c) => c.id)).toContain("cmp_1");
  });
});

const DAY = 86_400_000;

// ADR-0091: the niche and the individual. An audience can name a prospect
// reason other modules reported; the draft is written from that person's own
// reason, and the send is recorded as a response and against the prospect.
describe("prospect-sourced audiences", () => {
  async function prospectAudience(rule: unknown): Promise<string> {
    const campaignId = await seedCampaign();
    await ctx.db
      .update(schema.signalAudiences)
      .set({ definitionJson: JSON.stringify(rule) })
      .where(eq(schema.signalAudiences.id, "aud_1"));
    await ctx.db.insert(schema.signalProspects).values({
      id: "psp_1",
      tenantId: "t_1",
      customerId: "cus_1",
      reason: "quote_expired",
      evidenceJson: JSON.stringify({ productId: "prd_motor", expiredAt: ctx.now - 86_400_000 }),
      score: 70,
      state: "open",
      sourceRef: "qr_1",
      createdAt: ctx.now,
      updatedAt: ctx.now
    });
    return campaignId;
  }

  it("reaches the people a reason names, writes from their reason, and records the send three ways", async () => {
    await prospectAudience({ all: [{ field: "prospect.reason", op: "eq", value: "quote_expired" }] });
    const stub = makeStub();
    const gateway = new Gateway({ env: {}, providers: { "workers-ai": stub, anthropic: stub, "openai-compat": stub } });
    const outcome = await runAcquisitionSweep(ctx, gateway, {
      deliver: async () => ({ externalRef: "wamid.p", conversationId: "cnv_9" })
    });
    expect(outcome.sent).toBe(1);

    const evidence = stub.calls[0]!.messages.find((m) => m.role === "user")!.content;
    expect(evidence).toMatch(/Why this person: their quote expired/);
    const [row] = await ctx.db.select().from(schema.signalOutreach);
    expect(row).toMatchObject({ externalRef: "wamid.p", conversationId: "cnv_9" });
    const [response] = await ctx.db.select().from(schema.signalResponses);
    expect(response).toMatchObject({ kind: "lead", campaignId: row!.campaignId, audienceId: "aud_1", customerId: "cus_1", outreachId: row!.id });
    const [prospect] = await ctx.db.select().from(schema.signalProspects);
    expect(prospect!.state).toBe("contacted");
  });

  it("honours a score floor and skips people no longer open", async () => {
    await prospectAudience({ all: [{ field: "prospect.reason", op: "eq", value: "quote_expired" }, { field: "prospect.score", op: "gte", value: 80 }] });
    expect(await recipientsFor(ctx, { id: "cmp_1", name: "x", audienceId: "aud_1" })).toEqual([]);
    await ctx.db.update(schema.signalAudiences).set({ definitionJson: JSON.stringify({ all: [{ field: "prospect.reason", op: "eq", value: "quote_expired" }] }) });
    await ctx.db.update(schema.signalProspects).set({ state: "converted" });
    expect(await recipientsFor(ctx, { id: "cmp_1", name: "x", audienceId: "aud_1" })).toEqual([]);
  });

  // ADR-0130: the sweep sends up to a cap per tick, so the order IS the
  // targeting. The prospect branch ranks by intent × value — the score
  // weighted by the prospect's sized premium, clamped to 0.5–2× around the
  // tenant's median — instead of by id order, so a capped tick spends on the
  // most valuable identified need first.
  it("ranks the capped sweep by intent × value, not by id order", async () => {
    await prospectAudience({ all: [{ field: "prospect.reason", op: "eq", value: "quote_expired" }] });
    // psp_1 arrives unsized from the helper; size it at what will be the median.
    await ctx.db.update(schema.signalProspects).set({ estAnnualPremiumMinor: 100_000 }).where(eq(schema.signalProspects.id, "psp_1"));
    // Sized values [50k, 100k, 400k] → median 100k → weights: ≥ 2×median clamps
    // to 2.0, ≤ ½×median clamps to 0.5, unsized stays 1.0 — the absence of data
    // neither helps nor hurts. Composites: cus_2 60×2=120, cus_4 90×1=90,
    // cus_1 70×1=70, cus_3 65×0.5=32.5.
    const extra = [
      { n: 2, score: 60, est: 400_000 },
      { n: 3, score: 65, est: 50_000 },
      { n: 4, score: 90, est: null }
    ];
    for (const e of extra) {
      await ctx.db.insert(schema.customers).values({
        id: `cus_${e.n}`,
        tenantId: "t_1",
        nameJson: "{}",
        tagsJson: JSON.stringify([]),
        createdAt: ctx.now,
        updatedAt: ctx.now
      });
      await ctx.db.insert(schema.consents).values({
        id: `con_${e.n}`,
        tenantId: "t_1",
        customerId: `cus_${e.n}`,
        purposesJson: JSON.stringify({ marketing: true }),
        channelOptinsJson: JSON.stringify({ whatsapp: true }),
        source: "portal",
        ts: ctx.now
      });
      await ctx.db.insert(schema.signalProspects).values({
        id: `psp_${e.n}`,
        tenantId: "t_1",
        customerId: `cus_${e.n}`,
        reason: "quote_expired",
        evidenceJson: "{}",
        score: e.score,
        estAnnualPremiumMinor: e.est,
        state: "open",
        createdAt: ctx.now,
        updatedAt: ctx.now
      });
    }
    const recipients = await recipientsFor(ctx, { id: "cmp_1", name: "x", audienceId: "aud_1" });
    expect(recipients.map((r) => r.customerId)).toEqual(["cus_2", "cus_4", "cus_1", "cus_3"]);
  });

  it("resolves beyond the old 500 cap", async () => {
    await seedCampaign();
    const rows = Array.from({ length: 620 }, (_, i) => i);
    for (let i = 0; i < rows.length; i += 50) {
      const chunk = rows.slice(i, i + 50);
      await ctx.db.insert(schema.customers).values(
        chunk.map((k) => ({ id: `cus_bulk_${k}`, tenantId: "t_1", nameJson: "{}", tagsJson: JSON.stringify(["prospect"]), createdAt: ctx.now, updatedAt: ctx.now }))
      );
      await ctx.db.insert(schema.consents).values(
        chunk.map((k) => ({
          id: `con_bulk_${k}`,
          tenantId: "t_1",
          customerId: `cus_bulk_${k}`,
          purposesJson: JSON.stringify({ marketing: true }),
          channelOptinsJson: JSON.stringify({ whatsapp: true }),
          source: "portal",
          ts: ctx.now
        }))
      );
    }
    expect(await recipientsFor(ctx, { id: "cmp_1", name: "x", audienceId: "aud_1" })).toHaveLength(621);
  });

  it("withholds the configured share from the sender, by the function the readout uses", async () => {
    await seedCampaign();
    const n = 400;
    const rows = Array.from({ length: n }, (_, i) => i);
    for (let i = 0; i < rows.length; i += 50) {
      const chunk = rows.slice(i, i + 50);
      await ctx.db.insert(schema.customers).values(
        chunk.map((k) => ({ id: `cus_hold_${k}`, tenantId: "t_1", nameJson: "{}", tagsJson: JSON.stringify(["prospect"]), createdAt: ctx.now, updatedAt: ctx.now }))
      );
      await ctx.db.insert(schema.consents).values(
        chunk.map((k) => ({
          id: `con_hold_${k}`,
          tenantId: "t_1",
          customerId: `cus_hold_${k}`,
          purposesJson: JSON.stringify({ marketing: true }),
          channelOptinsJson: JSON.stringify({ whatsapp: true }),
          source: "portal",
          ts: ctx.now
        }))
      );
    }

    // The study is off unless a tenant configures it — the test above pins that. Turn it on the
    // only way an operator can.
    const study: Ctx = {
      ...ctx,
      policy: PolicyJson.parse({
        autoApprove: ["signal.outreach_send"],
        moduleConfig: { signal: { enabled: true, settings: { holdoutBps: 1000 } } }
      })
    };
    const reached = (await recipientsFor(study, { id: "cmp_1", name: "x", audienceId: "aud_1" }))
      .map((r) => r.customerId)
      .filter((id) => id.startsWith("cus_hold_"))
      .sort();

    const salt = holdoutSalt("t_1");
    const expected = rows.map((k) => `cus_hold_${k}`).filter((id) => !isHeldOut(id, salt, 1000)).sort();
    // Exactly the people the readout will call "treated" — not merely "fewer than before".
    expect(reached).toEqual(expected);
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.length).toBeLessThan(n);
  });
});

describe("the personal draft gate (evals/outreach-draft)", () => {
  it("drops a draft that states a number its evidence never gave", async () => {
    await seedCampaign();
    const stub = makeStub({ replies: ["Come back this week and take 20% off."] });
    const gateway = new Gateway({ env: {}, providers: { "workers-ai": stub, anthropic: stub, "openai-compat": stub } });
    const outcome = await runAcquisitionSweep(ctx, gateway, { deliver: async () => "x" });
    expect(outcome).toMatchObject({ sent: 0, droppedFlagged: 1 });
    expect(await ctx.db.select().from(schema.signalOutreach)).toEqual([]);
  });
});

describe("audienceRuleProblem", () => {
  it("accepts the shapes the resolver runs", () => {
    expect(audienceRuleProblem({ all: [{ field: "tagsJson", op: "contains", value: "vip" }] })).toBeNull();
    expect(audienceRuleProblem({ all: [{ field: "prospect.reason", op: "eq", value: "no_policy" }, { field: "prospect.score", op: "gte", value: 50 }] })).toBeNull();
  });

  it("names the leaf it cannot run, instead of resolving to nobody at send time", () => {
    expect(audienceRuleProblem({ all: [{ field: "policy.status", op: "eq", value: "active" }] })).toMatch(/policy\.status/);
    expect(audienceRuleProblem({ any: [] })).toMatch(/no rule/);
  });

  it("refuses churn risk: renewal outreach belongs to ORBIT's journeys", () => {
    expect(audienceRuleProblem({ all: [{ field: "prospect.reason", op: "eq", value: "churn_risk" }] })).toMatch(/ORBIT/);
  });
});

describe("the audiences resource refuses a rule outreach cannot run", () => {
  const audiences = BY_MODULE.signal!.find((r) => r.path === "audiences")!;
  const write = (values: Record<string, unknown>, existing: Record<string, unknown> | null = null) =>
    Promise.resolve().then(() => audiences.beforeWrite!(ctx, values, existing, {} as never));

  it("names the field on create", async () => {
    await expect(write({ name: "x", definitionJson: JSON.stringify({ all: [{ field: "policy.status", op: "eq", value: "active" }] }) })).rejects.toMatchObject({
      status: 400,
      extras: { errors: { definitionJson: expect.stringMatching(/policy\.status/) } }
    });
    await expect(write({ name: "x", definitionJson: JSON.stringify({ all: [{ field: "prospect.reason", op: "eq", value: "no_policy" }] }) })).resolves.toBeTruthy();
  });

  it("reads the rule whether it arrives as text or already parsed, as the web form sends it", async () => {
    await expect(write({ name: "x", definitionJson: { all: [{ field: "tagsJson", op: "contains", value: "vip" }] } })).resolves.toBeTruthy();
    await expect(write({ name: "x", definitionJson: { all: [{ field: "policy.status", op: "eq", value: "x" }] } })).rejects.toMatchObject({ status: 400 });
  });

  it("leaves a stored rule alone when an edit does not change it", async () => {
    const stored = { definitionJson: JSON.stringify({ all: [{ field: "policy.status", op: "eq", value: "x" }] }) };
    await expect(write({ name: "renamed" }, stored)).resolves.toBeTruthy();
    // The edit form posts it back, re-serialised.
    await expect(write({ name: "renamed", definitionJson: JSON.stringify(JSON.parse(stored.definitionJson), null, 2) }, stored)).resolves.toBeTruthy();
    await expect(write({ definitionJson: JSON.stringify({ all: [{ field: "policy.status", op: "eq", value: "y" }] }) }, stored)).rejects.toMatchObject({ status: 400 });
  });
});

describe("the suppression floor (docs/modules/signal.md §2.2)", () => {
  // The wiring, not the rule: `recipientsFor` is the one door a send passes
  // through, so a floor that is not applied here is not applied at all. The rule
  // itself is pinned in signal-suppression-floor.test.ts.
  const campaign = { id: "cmp_1", name: "Motor — always-on search", audienceId: "aud_1" };

  it("stops drafting to somebody who bought inside the window", async () => {
    await seedCampaign();
    expect(await recipientsFor(ctx, campaign)).toHaveLength(1);

    await ctx.db.insert(schema.signalAttributionEvents).values({
      id: "ate_1",
      tenantId: "t_1",
      customerId: "cus_1",
      touchType: "bind",
      channel: "meta",
      ts: ctx.now - 86_400_000
    });
    expect(await recipientsFor(ctx, campaign)).toEqual([]);
  });

  it("stops drafting to somebody with an open complaint", async () => {
    await seedCampaign();
    await ctx.db.insert(schema.axisComplaints).values({
      id: "cpl_1",
      tenantId: "t_1",
      ref: "CMP-1",
      customerId: "cus_1",
      channel: "email",
      categoryCode: "service",
      receivedAt: ctx.now - 86_400_000,
      dueAt: ctx.now + 2 * 86_400_000,
      state: "investigating",
      redressMinor: 0,
      createdAt: ctx.now - 86_400_000,
      updatedAt: ctx.now - 86_400_000
    });
    expect(await recipientsFor(ctx, campaign)).toEqual([]);
  });

  it("drafts again once the purchase is outside the window", async () => {
    // A floor that over-reaches silently shrinks a legitimate audience, so the
    // boundary matters as much as the rule.
    await seedCampaign();
    await ctx.db.insert(schema.signalAttributionEvents).values({
      id: "ate_old",
      tenantId: "t_1",
      customerId: "cus_1",
      touchType: "bind",
      channel: "meta",
      ts: ctx.now - 200 * 86_400_000
    });
    expect(await recipientsFor(ctx, campaign)).toHaveLength(1);
  });
});

// ADR-0131 §3.1 / E2: record the counterfactual. `recipientsFor` is the one door a send passes
// through, so it is where the arm is written down — for EVERY member who reaches the holdout
// check, treated and held-out alike, with the disposition the guardrails produced. The set of
// recipients it RETURNS must not change: this adds a durable log, it does not touch who is
// contacted (suppression → holdout → consent → channel, in that order, all still honoured).
describe("the assignment log (record the counterfactual)", () => {
  const BPS = 1000;
  const studyCtx = (): Ctx => ({
    ...ctx,
    policy: PolicyJson.parse({
      autoApprove: ["signal.outreach_send"],
      moduleConfig: { signal: { enabled: true, settings: { holdoutBps: BPS } } }
    })
  });

  async function seedProspectMember(
    customerId: string,
    o: { score: number; marketing: boolean; whatsapp: boolean; suppressed?: boolean }
  ): Promise<void> {
    const now = ctx.now;
    await ctx.db.insert(schema.signalProspects).values({
      id: `psp_${customerId}`,
      tenantId: "t_1",
      customerId,
      reason: "quote_expired",
      evidenceJson: "{}",
      score: o.score,
      state: "open",
      sourceRef: `qr_${customerId}`,
      createdAt: now,
      updatedAt: now
    });
    await ctx.db.insert(schema.consents).values({
      id: `con_${customerId}`,
      tenantId: "t_1",
      customerId,
      purposesJson: JSON.stringify({ marketing: o.marketing }),
      channelOptinsJson: JSON.stringify({ email: false, sms: false, whatsapp: o.whatsapp, voice: false, push: false }),
      source: "portal",
      ts: now
    });
    if (o.suppressed) {
      await ctx.db.insert(schema.signalAttributionEvents).values({
        id: `ate_${customerId}`,
        tenantId: "t_1",
        customerId,
        touchType: "bind",
        channel: "meta",
        ts: now - 86_400_000
      });
    }
  }

  it("logs an arm + disposition per member and returns exactly the eligible recipients", async () => {
    await seedCampaign();
    await ctx.db
      .update(schema.signalAudiences)
      .set({ definitionJson: JSON.stringify({ all: [{ field: "prospect.reason", op: "eq", value: "quote_expired" }] }) })
      .where(eq(schema.signalAudiences.id, "aud_1"));

    // Deterministic ids: one the study holds out, four it treats — found by the same hash the
    // sender and the readout use, so the test pins behaviour rather than betting on a bucket.
    const salt = holdoutSalt("t_1");
    let h = 0;
    let holdId = `cus_h${h}`;
    while (!isHeldOut(holdId, salt, BPS)) {
      h += 1;
      holdId = `cus_h${h}`;
    }
    const treatedIds: string[] = [];
    for (let i = 0; treatedIds.length < 4; i += 1) {
      const id = `cus_t${i}`;
      if (id !== holdId && !isHeldOut(id, salt, BPS)) treatedIds.push(id);
    }
    const [suppId, noconsId, nochanId, eligId] = treatedIds as [string, string, string, string];

    await seedProspectMember(holdId, { score: 95, marketing: true, whatsapp: true });
    await seedProspectMember(suppId, { score: 90, marketing: true, whatsapp: true, suppressed: true });
    await seedProspectMember(noconsId, { score: 85, marketing: false, whatsapp: true });
    await seedProspectMember(nochanId, { score: 80, marketing: true, whatsapp: false });
    await seedProspectMember(eligId, { score: 75, marketing: true, whatsapp: true });

    const out = await recipientsFor(studyCtx(), { id: "cmp_1", name: "x", audienceId: "aud_1" });
    // (a) behaviour unchanged: exactly the one eligible recipient, on whatsapp, no address.
    expect(out).toEqual([{ customerId: eligId, channel: "whatsapp", address: null }]);

    // (b) one assignment row per member, carrying the arm and disposition the decision produced.
    const rows = await ctx.db.select().from(schema.signalHoldoutAssignments);
    expect(rows).toHaveLength(5);
    const byCustomer = new Map(rows.map((r) => [r.customerId, r]));
    const expectRow = (id: string, arm: string, disposition: string): void => {
      const r = byCustomer.get(id)!;
      expect(r.arm).toBe(arm);
      expect(r.disposition).toBe(disposition);
      expect(r.holdoutBps).toBe(BPS);
      expect(r.saltVersion).toBe(salt);
      expect(r.reason).toBe("quote_expired");
      expect(r.audienceId).toBe("aud_1");
      expect(r.campaignId).toBe("cmp_1");
      expect(r.productId).toBeNull();
      expect(r.channelId).toBeNull();
      expect(r.ts).toBe(ctx.now);
    };
    expectRow(holdId, "holdout", "held_out");
    expectRow(suppId, "treated", "skipped_suppressed");
    expectRow(noconsId, "treated", "skipped_no_consent");
    expectRow(nochanId, "treated", "skipped_no_channel");
    expectRow(eligId, "treated", "eligible");
  });

  it("still logs every member when the study is off (bps=0), all treated", async () => {
    await seedCampaign(); // default ctx.policy has no holdoutBps → bps 0 → nobody held out
    const out = await recipientsFor(ctx, { id: "cmp_1", name: "x", audienceId: "aud_1" });
    expect(out).toHaveLength(1); // cus_1 is eligible (tag audience, whatsapp, marketing)
    const rows = await ctx.db.select().from(schema.signalHoldoutAssignments);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.customerId).toBe("cus_1");
    expect(rows[0]!.arm).toBe("treated");
    expect(rows[0]!.disposition).toBe("eligible");
    expect(rows[0]!.holdoutBps).toBe(0);
  });

  it("records a null reason for a tag-derived audience (no prospect to name it)", async () => {
    await seedCampaign(); // default rule: tagsJson contains prospect; member cus_1 has no prospect row
    await recipientsFor(studyCtx(), { id: "cmp_1", name: "x", audienceId: "aud_1" });
    const rows = await ctx.db.select().from(schema.signalHoldoutAssignments);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.customerId).toBe("cus_1");
    expect(rows[0]!.reason).toBeNull();
    expect(rows[0]!.holdoutBps).toBe(BPS);
    expect(rows[0]!.arm).toBe(isHeldOut("cus_1", holdoutSalt("t_1"), BPS) ? "holdout" : "treated");
  });
});

// Spec §8: the assignment log is kept 180 days (two-way door, §7). The purge is janitorial —
// it runs at the TOP of the sweep, before the quiet-hours early return, because a purge is not
// a send and the log grows exactly on the ticks that send nothing. Bounded per tick, and
// tenant-scoped: one tenant's retention never touches another's counterfactual.
describe("assignment log retention (spec §8)", () => {
  it("purges this tenant's expired rows at the top of the sweep, even a quiet one", async () => {
    const T = "t_m1_purge";
    const now = Date.parse("2026-08-20T17:30:00Z"); // 21:30 Asia/Dubai → inside quiet hours (20–08)
    const pctx: Ctx = {
      ...ctx,
      tenantId: T,
      actor: { kind: "system", id: "scheduler", tenantId: T, grants: [] },
      now,
      policy: PolicyJson.parse({ autoApprove: [], timezone: "Asia/Dubai" })
    };
    const DAY = 86_400_000;
    const row = (id: string, tenantId: string, ts: number) => ({
      id,
      tenantId,
      customerId: `cus_${id}`,
      campaignId: "cmp_m1",
      audienceId: "aud_m1",
      reason: "quote_expired",
      productId: null,
      channelId: null,
      arm: "treated",
      disposition: "eligible",
      holdoutBps: 1000,
      saltVersion: holdoutSalt(tenantId),
      ts
    });
    await ctx.db.insert(schema.signalHoldoutAssignments).values([
      row("asg_stale_1", T, now - 181 * DAY),
      row("asg_stale_2", T, now - 181 * DAY),
      row("asg_fresh", T, now - 1 * DAY),
      row("asg_other_tenant", "t_m1_purge_other", now - 181 * DAY)
    ]);

    const outcome = await runAcquisitionSweep(pctx, stubGateway(), { deliver: async () => "x" });
    // The quiet tick sends nothing…
    expect(outcome).toEqual({ sent: 0, pendingApproval: 0, skippedQuietHours: 0, skippedCap: 0, droppedFlagged: 0 });
    // …but the janitor already ran: T's stale rows are gone, its fresh row is kept, and the
    // other tenant's log is untouched.
    const kept = await ctx.db.select({ id: schema.signalHoldoutAssignments.id }).from(schema.signalHoldoutAssignments);
    expect(kept.map((r) => r.id).sort()).toEqual(["asg_fresh", "asg_other_tenant"]);
  });
});

// Register §68.4 deviation #3: the reason recorded beside the arm must be the reason the member
// is TARGETED now. The targeting branch resolves only open/contacted prospects; reasonByCustomer
// used to read every state, so a stale higher-score row (an expired churn_risk prospect — churn
// is ORBIT's journey, never acquisition's) could misattribute the segment the M1 rank weights.
describe("the logged reason matches the targeting predicate", () => {
  it("logs the live prospect's reason, not a stale higher-score one", async () => {
    await seedCampaign(); // tag audience; member cus_1
    const now = ctx.now;
    await ctx.db.insert(schema.signalProspects).values({
      id: "psp_stale",
      tenantId: "t_1",
      customerId: "cus_1",
      reason: "churn_risk",
      evidenceJson: "{}",
      score: 90,
      state: "expired",
      createdAt: now,
      updatedAt: now
    });
    await ctx.db.insert(schema.signalProspects).values({
      id: "psp_live",
      tenantId: "t_1",
      customerId: "cus_1",
      reason: "quote_expired",
      evidenceJson: "{}",
      score: 10,
      state: "open",
      createdAt: now,
      updatedAt: now
    });

    await recipientsFor(ctx, { id: "cmp_1", name: "x", audienceId: "aud_1" });
    const rows = await ctx.db.select().from(schema.signalHoldoutAssignments);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reason).toBe("quote_expired");
  });
});

// ADR-0131 MIGRATE M1 (spec §3.6): rank = score × valueWeight × upliftWeight. The uplift weight
// comes from the segment's own measured incrementality through the durable assignment log — the
// same study the readout route shows — computed once per sweep tick, cached, and SPARSE: only
// segments with a proven lift differ from 1.0, so a cold start is v0 by construction. Every
// fixture here carries its own tenant id: the cache is module-level (keyed by tenant + study
// bps) and each test gets a fresh in-memory DB, so tenant separation is what keeps one test's
// weights out of the next.
describe("M1 uplift weights (measure → weight → rank)", () => {
  const BPS = 1000;
  const studyPolicy = PolicyJson.parse({
    autoApprove: ["signal.outreach_send"],
    moduleConfig: { signal: { enabled: true, settings: { holdoutBps: BPS } } }
  });
  const tenantCtx = (tenantId: string, o: { policy?: PolicyJson; now?: number } = {}): Ctx => ({
    ...ctx,
    tenantId,
    actor: {
      kind: "system",
      id: "scheduler",
      tenantId,
      grants: [{ roleKey: "tenant.admin", permissions: permissionsForRole("tenant.admin") }]
    },
    now: o.now ?? ctx.now,
    policy: o.policy ?? studyPolicy
  });

  /**
   * A study in the assignment log: `treated`/`holdout` distinct customers under the reason, the
   * first `treatedConv`/`holdoutConv` of them with an in-window bind. Chunked ≤ 7 assignment rows
   * (13 cols × 7 = 91 bound params) and ≤ 9 quote rows (10 × 9 = 90): D1 caps a statement near
   * 100 params and libsql would pass a larger one silently.
   */
  async function seedStudy(
    tenantId: string,
    o: { reason?: string; bps?: number; treated?: number; holdout?: number; treatedConv?: number; holdoutConv?: number } = {}
  ): Promise<void> {
    const reason = o.reason ?? "quote_expired";
    const bps = o.bps ?? BPS;
    const armRows = (arm: "treated" | "holdout", n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `asg_${tenantId}_${reason}_${arm}_${i}`,
        tenantId,
        customerId: `cus_${tenantId}_${reason}_${arm}_${i}`,
        campaignId: "cmp_m1",
        audienceId: "aud_m1",
        reason,
        productId: null,
        channelId: null,
        arm,
        disposition: arm === "holdout" ? "held_out" : "eligible",
        holdoutBps: bps,
        saltVersion: holdoutSalt(tenantId),
        ts: ctx.now - 86_400_000
      }));
    const treated = armRows("treated", o.treated ?? 200);
    const holdout = armRows("holdout", o.holdout ?? 200);
    const asg = [...treated, ...holdout];
    for (let i = 0; i < asg.length; i += 7) {
      await ctx.db.insert(schema.signalHoldoutAssignments).values(asg.slice(i, i + 7));
    }
    const converted = [...treated.slice(0, o.treatedConv ?? 60), ...holdout.slice(0, o.holdoutConv ?? 20)].map((r) => ({
      id: `qr_${r.customerId}`,
      tenantId,
      customerId: r.customerId,
      channelId: "ch_1",
      productId: "pr_1",
      inputsJson: "{}",
      currency: "AED",
      state: "converted",
      createdAt: ctx.now - 3_600_000,
      updatedAt: ctx.now - 3_600_000
    }));
    for (let i = 0; i < converted.length; i += 9) {
      await ctx.db.insert(schema.distQuoteRequests).values(converted.slice(i, i + 9));
    }
  }

  describe("upliftWeightsByReason", () => {
    it("maps a proven segment to its clamped weight, sparsely", async () => {
      const T = "t_m1_map1";
      // 200 vs 200 with 60 vs 20 binds → +20pp, z = 5.0 → lift_proven → 1 + 20 × 200/400 = 11 → clamped to 2.
      await seedStudy(T, { reason: "quote_expired" });
      // A second reason below the floor → underpowered → weight exactly 1.0 → absent from the sparse map.
      await seedStudy(T, { reason: "no_policy", treated: 50, holdout: 50, treatedConv: 20, holdoutConv: 2 });
      expect(await upliftWeightsByReason(tenantCtx(T))).toEqual(new Map([["quote_expired", 2]]));
    });

    it("is empty when the log is empty — cold start is ADR-0130 by construction", async () => {
      expect(await upliftWeightsByReason(tenantCtx("t_m1_map2"))).toEqual(new Map());
    });

    it("is empty when no study is configured (bps 0), whatever the log holds", async () => {
      const T = "t_m1_map3";
      await seedStudy(T, {});
      const plain = PolicyJson.parse({ autoApprove: [] });
      expect(await upliftWeightsByReason(tenantCtx(T, { policy: plain }))).toEqual(new Map());
    });

    it("is empty when the log was written under another bps — never mixes arms", async () => {
      const T = "t_m1_map4";
      await seedStudy(T, { bps: 500 });
      expect(await upliftWeightsByReason(tenantCtx(T))).toEqual(new Map());
    });

    it("never throws: a failing readout degrades to no weights (spec §5)", async () => {
      const broken = {
        ...tenantCtx("t_m1_map5"),
        db: {
          select: () => {
            throw new Error("readout down");
          }
        }
      } as unknown as Ctx;
      await expect(upliftWeightsByReason(broken)).resolves.toEqual(new Map());
    });

    it("caches per tenant for one sweep cadence, measured against ctx.now", async () => {
      const T = "t_m1_map6";
      await seedStudy(T, {});
      expect(await upliftWeightsByReason(tenantCtx(T))).toEqual(new Map([["quote_expired", 2]]));
      // The study disappears; a fresh entry must serve the cached weights without a recompute.
      await ctx.db.delete(schema.signalHoldoutAssignments).where(eq(schema.signalHoldoutAssignments.tenantId, T));
      expect(await upliftWeightsByReason(tenantCtx(T))).toEqual(new Map([["quote_expired", 2]]));
      // Past the TTL the entry is stale → recompute → the empty log shows through.
      const later = tenantCtx(T, { now: ctx.now + 5 * 60_000 + 1 });
      expect(await upliftWeightsByReason(later)).toEqual(new Map());
    });
  });

  describe("the rank blend (spec §3.6)", () => {
    async function seedRankWorld(
      tenantId: string,
      def: unknown,
      prospects: { id: string; reason: string; score: number; est: number | null }[]
    ): Promise<string> {
      const audienceId = `aud_${tenantId}`;
      await ctx.db.insert(schema.signalAudiences).values({
        id: audienceId,
        tenantId,
        name: "Rank pool",
        definitionJson: JSON.stringify(def),
        refreshPolicy: "manual",
        consentPurposes: "marketing",
        createdBy: "user:1",
        createdAt: ctx.now,
        updatedAt: ctx.now
      });
      for (let i = 0; i < prospects.length; i += 9) {
        await ctx.db.insert(schema.signalProspects).values(
          prospects.slice(i, i + 9).map((p) => ({
            id: `psp_${tenantId}_${p.id}`,
            tenantId,
            customerId: p.id,
            reason: p.reason,
            evidenceJson: "{}",
            score: p.score,
            estAnnualPremiumMinor: p.est,
            state: "open",
            createdAt: ctx.now,
            updatedAt: ctx.now
          }))
        );
      }
      return audienceId;
    }

    // `any` is a union: the resolver must span both reasons in ONE ranked list, or a measured
    // lift can never reorder anything (spec §3.6 — the lead-approved R1 shape).
    const anyTwoReasons = {
      any: [
        { field: "prospect.reason", op: "eq", value: "quote_expired" },
        { field: "prospect.reason", op: "eq", value: "no_policy" }
      ]
    };

    it("ranks a proven segment above an unmeasured one at equal intent × value", async () => {
      const T = "t_m1_rank_b";
      await seedStudy(T, { reason: "quote_expired" }); // +20pp at the floor → weight clamped to 2.0
      const aud = await seedRankWorld(T, anyTwoReasons, [
        { id: "cus_b_q", reason: "no_policy", score: 50, est: 100_000 },
        { id: "cus_b_r", reason: "quote_expired", score: 50, est: 100_000 }
      ]);
      // Equal score, equal size → equal ADR-0130 rank; the tie-break (customerId) would put q
      // first. The proven segment's ×2 must lift cus_b_r above cus_b_q — the reorder no prior
      // and no value weight can produce.
      expect(await audienceMemberIds(tenantCtx(T), aud)).toEqual(["cus_b_r", "cus_b_q"]);
    });

    it("resolves a multi-reason any audience as one ADR-0130 ranked list at cold start", async () => {
      const T = "t_m1_rank_c";
      // Underpowered by design: the union membership stands on its own, weights earn nothing.
      await seedStudy(T, { reason: "quote_expired", treated: 50, holdout: 50, treatedConv: 20, holdoutConv: 2 });
      const aud = await seedRankWorld(T, anyTwoReasons, [
        { id: "cus_c_q", reason: "no_policy", score: 60, est: 100_000 },
        { id: "cus_c_r", reason: "quote_expired", score: 50, est: 100_000 }
      ]);
      expect(await audienceMemberIds(tenantCtx(T), aud)).toEqual(["cus_c_q", "cus_c_r"]);
    });

    it("never ranks a reversed segment down: lift_reversed is a guardrail, not a weight", async () => {
      const T = "t_m1_rank_rev";
      await seedStudy(T, { reason: "quote_expired", treatedConv: 20, holdoutConv: 60 }); // −20pp, z = −5 → lift_reversed
      const aud = await seedRankWorld(T, anyTwoReasons, [
        { id: "cus_rev_q", reason: "no_policy", score: 50, est: 100_000 },
        { id: "cus_rev_r", reason: "quote_expired", score: 50, est: 100_000 }
      ]);
      // The proven-case shape with the verdict flipped → weight exactly 1.0 → the ADR-0130
      // tie-break decides: q before r. A negative weight would have buried r; a silent demotion
      // is not a guardrail (spec §5: reversal → alert + operator-gated stop).
      expect(await audienceMemberIds(tenantCtx(T), aud)).toEqual(["cus_rev_q", "cus_rev_r"]);
    });

    it("ignores a study logged under another bps (config drift never mixes arms)", async () => {
      const T = "t_m1_rank_drift";
      await seedStudy(T, { reason: "quote_expired", bps: 500 }); // would prove +20pp at 500…
      const aud = await seedRankWorld(T, anyTwoReasons, [
        { id: "cus_d_q", reason: "no_policy", score: 50, est: 100_000 },
        { id: "cus_d_r", reason: "quote_expired", score: 50, est: 100_000 }
      ]);
      // …but the tenant runs 1000 → no coherent study → no weight → ADR-0130 order.
      expect(await audienceMemberIds(tenantCtx(T), aud)).toEqual(["cus_d_q", "cus_d_r"]);
    });

    it("keeps a single-reason audience exactly ADR-0130 while no segment clears the floor", async () => {
      const T = "t_m1_rank_cold1";
      const aud = await seedRankWorld(T, { all: [{ field: "prospect.reason", op: "eq", value: "quote_expired" }] }, [
        { id: "cus_k1", reason: "quote_expired", score: 90, est: 100_000 },
        { id: "cus_k2", reason: "quote_expired", score: 70, est: 400_000 },
        { id: "cus_k3", reason: "quote_expired", score: 60, est: 200_000 }
      ]);
      // Sized [100k, 200k, 400k] → median 200k → value weights 0.5 / 2.0 / 1.0 → ranks 45 / 140 / 60.
      expect(await audienceMemberIds(tenantCtx(T), aud)).toEqual(["cus_k2", "cus_k3", "cus_k1"]);
    });

    it("leaves order untouched within one segment: a uniform scalar is inert", async () => {
      const T = "t_m1_rank_inert";
      await seedStudy(T, { reason: "quote_expired" }); // proven → the 2.0 weight applies…
      const aud = await seedRankWorld(T, { all: [{ field: "prospect.reason", op: "eq", value: "quote_expired" }] }, [
        { id: "cus_i1", reason: "quote_expired", score: 90, est: 100_000 },
        { id: "cus_i2", reason: "quote_expired", score: 70, est: 400_000 },
        { id: "cus_i3", reason: "quote_expired", score: 60, est: 200_000 }
      ]);
      // …uniformly to every row: every rank doubles, so the order cannot change — the same
      // ADR-0130 sequence as the cold-start case above. This is why the multi-reason path
      // exists: measured lift reorders ACROSS segments, never within one.
      expect(await audienceMemberIds(tenantCtx(T), aud)).toEqual(["cus_i2", "cus_i3", "cus_i1"]);
    });
  });
});
