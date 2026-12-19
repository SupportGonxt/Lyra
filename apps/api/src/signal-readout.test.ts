import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { EntitlementsJson, PolicyJson, schema } from "@lyra/db";
import { holdoutSalt, isHeldOut, type Ctx } from "@lyra/core";
import { onError } from "./mw.js";
import { signalRoutes } from "./routes/signal.js";
import type { App } from "./env.js";

// E1 (ADR-0131 §6): the readout route read `holdoutBps` ONLY from a query parameter the UI never
// sends, so it always resolved to 0, nobody was ever held out, and every readout came back
// `no_holdout` — a dead wire hiding the study the sender was actually running. It must read the
// tenant's configured bps the same way the sender does (moduleSettings), with the query parameter
// as an explicit override, and expose the durable segment readout when `?segment=` is present
// while leaving the segment-less shape exactly as it was.

const MIGRATIONS = join(import.meta.dirname, "..", "..", "..", "packages", "db", "migrations");
const BPS = 1000;
const SALT = holdoutSalt("t_1");
let ctx: Ctx;

beforeEach(async () => {
  const client = createClient({ url: ":memory:" });
  for (const s of readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .flatMap((f) => readFileSync(join(MIGRATIONS, f), "utf8").split("--> statement-breakpoint"))
    .map((x) => x.trim())
    .filter(Boolean)) {
    await client.execute(s);
  }
  ctx = {
    db: drizzle(client) as unknown as Ctx["db"],
    tenantId: "t_1",
    actor: { kind: "user", id: "u_1", tenantId: "t_1", grants: [] },
    requestId: "req_1",
    now: Date.now(),
    locale: "en",
    policy: PolicyJson.parse({ moduleConfig: { signal: { enabled: true, settings: { holdoutBps: BPS } } } }),
    entitlements: EntitlementsJson.parse({})
  };
});

async function get(path: string, permissions: string[] = ["signal:spend:read"]) {
  const a = new Hono<App>();
  a.onError(onError);
  a.use("*", async (c, next) => {
    c.set("ctx", {
      ...ctx,
      actor: { kind: "user", id: "u_1", tenantId: "t_1", grants: [{ roleKey: "t", permissions: permissions as never }] }
    });
    await next();
  });
  a.route("/", signalRoutes);
  const res = await a.fetch(new Request(`http://api.test${path}`));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** Find `n` distinct ids that hash into / out of the holdout at BPS — deterministic, not luck. */
function idsHeldOut(n: number, prefix: string): string[] {
  const out: string[] = [];
  for (let i = 0; out.length < n; i += 1) {
    const id = `${prefix}${i}`;
    if (isHeldOut(id, SALT, BPS)) out.push(id);
  }
  return out;
}
function idsTreated(n: number, prefix: string): string[] {
  const out: string[] = [];
  for (let i = 0; out.length < n; i += 1) {
    const id = `${prefix}${i}`;
    if (!isHeldOut(id, SALT, BPS)) out.push(id);
  }
  return out;
}

/** Seed demand rows (the ITT conversion truth) — `holdout` of them hash into the holdout at BPS. */
async function seedDemand(total: number, holdout: number): Promise<void> {
  const now = Date.now();
  const ids = [...idsHeldOut(holdout, "cus_h"), ...idsTreated(total - holdout, "cus_t")];
  const rows = ids.map((customerId, i) => ({
    id: `qr_${i}`,
    tenantId: "t_1",
    customerId,
    channelId: "ch_1",
    productId: "pr_1",
    inputsJson: "{}",
    currency: "AED",
    state: "converted",
    createdAt: now - 1000,
    updatedAt: now - 1000
  }));
  for (let i = 0; i < rows.length; i += 50) {
    await ctx.db.insert(schema.distQuoteRequests).values(rows.slice(i, i + 50) as never);
  }
}

describe("GET /incrementality/readout", () => {
  it("reads the configured holdoutBps when the query omits it — no more permanent no_holdout", async () => {
    await seedDemand(120, 8); // 8 hash into the holdout at BPS, 112 treated
    const out = await get("/incrementality/readout");
    expect(out.status).toBe(200);
    // The bug resolved bps to 0 → nobody held out → always no_holdout. With the tenant's bps=1000
    // read server-side, the holdout arm is real and the estimator gives an honest verdict.
    expect(out.body.verdict).not.toBe("no_holdout");
    expect(out.body.verdict).toBe("underpowered"); // 8 held out is below the 200/arm floor
    expect((out.body.holdout as { eligible: number }).eligible).toBe(8);
    expect((out.body.treated as { eligible: number }).eligible).toBe(112);
  });

  it("still honours an explicit ?holdoutBps query override", async () => {
    await seedDemand(120, 8);
    const out = await get("/incrementality/readout?holdoutBps=0");
    expect(out.status).toBe(200);
    expect(out.body.verdict).toBe("no_holdout"); // bps 0 → nobody held out, by explicit override
  });

  it("keeps today's single-readout shape when ?segment= is absent", async () => {
    await seedDemand(120, 8);
    const out = await get("/incrementality/readout");
    expect(out.body.segment).toBeUndefined();
    expect(out.body.cells).toBeUndefined();
    expect(out.body.scope).toBe("owned_outreach");
    expect(out.body.treated).toBeDefined();
    expect(out.body.holdout).toBeDefined();
  });

  it("returns the segmented durable-log readout when ?segment= is present", async () => {
    const now = Date.now();
    // The durable log carries the arm directly, so seed it exactly: 120 treated, 8 held out, bps=1000.
    const treated = idsTreated(120, "cus_t");
    const holdout = idsHeldOut(8, "cus_h");
    const asg = [
      ...treated.map((customerId, i) => ({
        id: `asg_t${i}`, tenantId: "t_1", customerId, campaignId: "cmp_1", audienceId: "aud_1",
        reason: "quote_expired", productId: null, channelId: null, arm: "treated", disposition: "eligible",
        holdoutBps: BPS, saltVersion: SALT, ts: now - 1000
      })),
      ...holdout.map((customerId, i) => ({
        id: `asg_h${i}`, tenantId: "t_1", customerId, campaignId: "cmp_1", audienceId: "aud_1",
        reason: "quote_expired", productId: null, channelId: null, arm: "holdout", disposition: "held_out",
        holdoutBps: BPS, saltVersion: SALT, ts: now - 1000
      }))
    ];
    for (let i = 0; i < asg.length; i += 7) {
      await ctx.db.insert(schema.signalHoldoutAssignments).values(asg.slice(i, i + 7) as never);
    }
    // Conversions for 24 of the treated people (the ITT bind truth).
    const conv = treated.slice(0, 24).map((customerId, i) => ({
      id: `qr_${i}`, tenantId: "t_1", customerId, channelId: "ch_1", productId: "pr_1",
      inputsJson: "{}", currency: "AED", state: "converted", createdAt: now - 1000, updatedAt: now - 1000
    }));
    for (let i = 0; i < conv.length; i += 50) {
      await ctx.db.insert(schema.distQuoteRequests).values(conv.slice(i, i + 50) as never);
    }

    const out = await get("/incrementality/readout?segment=global");
    expect(out.status).toBe(200);
    expect(out.body.segment).toBe("global");
    const cells = out.body.cells as { key: string; source: string; verdict: string; treated: { eligible: number; converted: number }; holdout: { eligible: number } }[];
    expect(cells).toHaveLength(1);
    expect(cells[0]!.key).toBe("global");
    expect(cells[0]!.source).toBe("log"); // durable rows existed for bps=1000
    expect(cells[0]!.treated.eligible).toBe(120);
    expect(cells[0]!.treated.converted).toBe(24);
    expect(cells[0]!.holdout.eligible).toBe(8);
    expect(cells[0]!.verdict).toBe("underpowered");
  });

  it("refuses an unknown segment rather than silently returning an empty cut", async () => {
    const out = await get("/incrementality/readout?segment=nonsense");
    expect(out.status).toBe(400);
  });
});
