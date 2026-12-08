import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { beforeAll, describe, expect, it } from "vitest";
import { EntitlementsJson, PolicyJson, schema } from "@lyra/db";
import { permissionsForRole, seed, type Ctx } from "@lyra/core";
import { latentDemand } from "./signal-latent-demand.js";

// The engine behind the latent-demand view: the quotes the panel would not give.
//
// The distinction the fixture exists to prove is the one the field names hide.
// `responded_count` counts EVERY answer, and a decline is an answer — so a
// request the whole panel declined has a non-zero responded count and is still
// unpriced. A test that defined latent demand as `responded_count = 0` would
// pass on this fixture while reporting an empty view, which is exactly the bug
// this file is here to catch.

const MIGRATIONS = join(import.meta.dirname, "..", "..", "..", "..", "packages", "db", "migrations");

function migrationStatements(): string[] {
  return readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .flatMap((f) => readFileSync(join(MIGRATIONS, f), "utf8").split("--> statement-breakpoint"))
    .map((s) => s.trim())
    .filter(Boolean);
}

let client: Client;
let ctx: Ctx;

const NOW = Date.UTC(2026, 3, 1, 8, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

let seq = 0;
function request(productId: string, channelId: string, createdAt: number) {
  return {
    id: `qr_${seq++}`,
    tenantId: ctx.tenantId,
    channelId,
    productId,
    inputsJson: "{}",
    currency: "AED",
    createdAt,
    updatedAt: createdAt
  };
}
function response(requestId: string, state: string, declineReason: string | null = null) {
  return {
    id: `qrs_${seq++}`,
    tenantId: ctx.tenantId,
    requestId,
    offeringId: "off_1",
    providerId: "prov_1",
    state,
    declineReason,
    createdAt: NOW,
    updatedAt: NOW
  };
}

beforeAll(async () => {
  client = createClient({ url: ":memory:" });
  for (const stmt of migrationStatements()) {
    try {
      await client.execute(stmt);
    } catch (e) {
      // The migration set is replayed flat, and at least one ALTER re-adds a column an
      // earlier migration already created. Replaying is idempotent for everything else,
      // so this specific no-op is skipped rather than failing the whole fixture.
      const msg = String((e as Error).message);
      if (!/duplicate column name/i.test(msg)) throw e;
    }
  }
  const db = drizzle(client) as never;
  const r = await seed(db as never, { password: "latent-demand-test-password-2026" });
  ctx = {
    db: db as never,
    tenantId: r.tenantId,
    actor: {
      kind: "user",
      id: "u_1",
      tenantId: r.tenantId,
      grants: [{ roleKey: "signal.lead", permissions: permissionsForRole("signal.lead") }]
    },
    requestId: "req_1",
    now: NOW,
    locale: "en",
    policy: PolicyJson.parse({}),
    entitlements: EntitlementsJson.parse({})
  };

  const reqs: ReturnType<typeof request>[] = [];
  const resps: ReturnType<typeof response>[] = [];

  // motor / web — 25 requests, 21 of them declined by the whole panel.
  // Under the k floor? No: 21 >= 20. So this cell reports.
  for (let i = 0; i < 25; i++) {
    const q = request("motor", "web", NOW - i * DAY);
    reqs.push(q);
    if (i < 4) resps.push(response(q.id, "quoted"));
    else if (i < 21) resps.push(response(q.id, "declined", "outside appetite"));
    else if (i < 23) resps.push(response(q.id, "timeout"));
    // the last 2 get no response at all -> no_answer
  }

  // health / web — 8 requests, all declined. Below the floor of 20 -> suppressed.
  for (let i = 0; i < 8; i++) {
    const q = request("health", "web", NOW - i * DAY);
    reqs.push(q);
    resps.push(response(q.id, "declined", "chronic condition excluded"));
  }

  // travel / app — 30 requests, all priced. Not latent demand at all.
  for (let i = 0; i < 30; i++) {
    const q = request("travel", "app", NOW - i * DAY);
    reqs.push(q);
    resps.push(response(q.id, "quoted"));
  }

  // motor / app — 5 requests, outside the 90-day window. Must not appear.
  for (let i = 0; i < 5; i++) {
    const q = request("motor", "app", NOW - 200 * DAY);
    reqs.push(q);
    resps.push(response(q.id, "declined", "old"));
  }

  await ctx.db.insert(schema.distQuoteRequests).values(reqs);
  await ctx.db.insert(schema.distQuoteResponses).values(resps);
});

describe("latentDemand", () => {
  it("counts a declined request as unpriced, which responded_count would not", async () => {
    const r = await latentDemand(ctx);
    const motorWeb = r.cells.find((c) => c.productId === "motor" && c.channelId === "web");
    expect(motorWeb).toBeDefined();
    // 25 requests, 4 priced -> 21 unpriced. The 21 declined/timeout rows all have a
    // response, so a definition keyed on answered-ness would report 0.
    expect(motorWeb!.requests).toBe(25);
    expect(motorWeb!.unpriced).toBe(21);
    expect(motorWeb!.unpricedRate).toBe(84);
    expect(motorWeb!.suppressed).toBe(false);
  });

  it("separates a panel that declined from one that never answered", async () => {
    const r = await latentDemand(ctx);
    const cell = r.cells.find((c) => c.productId === "motor" && c.channelId === "web")!;
    const byReason = Object.fromEntries(cell.reasons.map((x) => [x.reason, x.count]));
    expect(byReason.declined).toBe(17);
    expect(byReason.timeout).toBe(2);
    // Never answered is a fanout problem; declined is an appetite problem.
    expect(byReason.no_answer).toBe(2);
  });

  it("keeps the panel's own words, because 'outside appetite' is the finding", async () => {
    const r = await latentDemand(ctx);
    const cell = r.cells.find((c) => c.productId === "motor" && c.channelId === "web")!;
    expect(cell.reasons[0]!.declineReason).toBe("outside appetite");
  });

  it("suppresses a cell under the k floor and says so", async () => {
    const r = await latentDemand(ctx);
    const health = r.cells.find((c) => c.productId === "health")!;
    expect(health.unpriced).toBe(8);
    expect(health.suppressed).toBe(true);
    expect(health.reasons).toEqual([]);
    // The request count is the tenant's own traffic and stays visible.
    expect(health.requests).toBe(8);
  });

  it("ranks the least-served line first", async () => {
    const r = await latentDemand(ctx);
    const rates = r.cells.map((c) => c.unpricedRate);
    expect(rates).toEqual([...rates].sort((a, b) => b - a));
  });

  it("does not count a fully priced line as latent demand", async () => {
    const r = await latentDemand(ctx);
    expect(r.cells.some((c) => c.productId === "travel")).toBe(false);
  });

  it("ignores requests outside the window", async () => {
    const r = await latentDemand(ctx);
    expect(r.cells.some((c) => c.productId === "motor" && c.channelId === "app")).toBe(false);
    // `seed()` provisions its own request, so the exact total is seed-dependent; the
    // fixture's own three cells are what this asserts.
    expect(r.requestsConsidered).toBeGreaterThanOrEqual(63);
    expect(r.unpricedConsidered).toBe(29);
  });

  it("respects a raised floor and ignores an attempt to lower it", async () => {
    // 21 survives a floor of 20; raising to 22 suppresses it.
    const raised = await latentDemand(ctx, { floor: 22 });
    expect(raised.cells.find((c) => c.productId === "motor" && c.channelId === "web")!.suppressed).toBe(true);
    expect(raised.floor).toBe(22);

    // A caller asking for 1 must not un-suppress single-person cells.
    const lowered = await latentDemand(ctx, { floor: 1 });
    expect(lowered.floor).toBe(20);
    expect(lowered.cells.find((c) => c.productId === "health")!.suppressed).toBe(true);
  });
});
