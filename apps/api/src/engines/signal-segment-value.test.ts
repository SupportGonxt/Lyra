import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { beforeAll, describe, expect, it } from "vitest";
import { EntitlementsJson, PolicyJson, schema } from "@lyra/db";
import { permissionsForRole, seed, type Ctx } from "@lyra/core";
import { segmentValue } from "./signal-segment-value.js";

// Segment value: what a cohort is worth, and what is NOT known about it.
//
// The fixture exists to prove the failure the spec calls out — that a missing CAC must
// not be read as a zero cost. A ranking that treated `cac = 0` as a default would place
// the most expensive-to-acquire segment at the top, which is worse than no ranking at
// all, because it looks like a recommendation.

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
function request(productId: string, channelId: string, state: string, createdAt = NOW) {
  return {
    id: `qr_${seq++}`,
    tenantId: ctx.tenantId,
    channelId,
    productId,
    inputsJson: "{}",
    currency: "AED",
    state,
    createdAt,
    updatedAt: createdAt
  };
}
function soldResponse(requestId: string, commissionMinor: number) {
  return {
    id: `qrs_${seq++}`,
    tenantId: ctx.tenantId,
    requestId,
    offeringId: "off_1",
    providerId: "prov_1",
    state: "quoted",
    commissionMinor,
    soldAt: NOW,
    createdAt: NOW,
    updatedAt: NOW
  };
}
function unsoldQuote(requestId: string, commissionMinor: number) {
  return {
    id: `qrs_${seq++}`,
    tenantId: ctx.tenantId,
    requestId,
    offeringId: "off_2",
    providerId: "prov_2",
    state: "quoted",
    commissionMinor,
    soldAt: null,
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
      if (!/duplicate column name/i.test(String((e as Error).message))) throw e;
    }
  }
  const db = drizzle(client) as never;
  const r = await seed(db as never, { password: "segment-value-test-password-2026" });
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
  const resps: ReturnType<typeof soldResponse>[] = [];

  // motor/web — 10 requests, 5 bound, commission 1000 each on the SOLD row.
  // A losing quote at 5000 sits on the same request: if commission were read from any
  // quoted row the mean would be inflated, which is what test 2 catches.
  for (let i = 0; i < 10; i++) {
    const bound = i < 5;
    const q = request("motor", "web", bound ? "converted" : "complete");
    reqs.push(q);
    if (bound) {
      resps.push(soldResponse(q.id, 1000));
      resps.push(unsoldQuote(q.id, 5000) as never);
    } else {
      resps.push(unsoldQuote(q.id, 5000) as never);
    }
  }

  // health/app — 8 requests, all bound, commission 200 each. No CAC will be supplied.
  for (let i = 0; i < 8; i++) {
    const q = request("health", "app", "converted");
    reqs.push(q);
    resps.push(soldResponse(q.id, 200));
  }

  // travel/app — 6 requests, none bound. Nothing has been proven to earn here.
  for (let i = 0; i < 6; i++) {
    reqs.push(request("travel", "app", "complete"));
  }

  await ctx.db.insert(schema.distQuoteRequests).values(reqs);
  if (resps.length > 0) {
    await ctx.db.insert(schema.distQuoteResponses).values(resps.map((x) => x as never));
  }
});

describe("segmentValue", () => {
  it("computes contribution from bound requests only", async () => {
    const r = await segmentValue(ctx);
    const motor = r.segments.find((s) => s.productId === "motor")!;
    expect(motor.requests).toBe(10);
    expect(motor.bound).toBe(5);
    expect(motor.bindRate).toBe(50);
    expect(motor.commissionPerPolicyMinor).toBe(1000);
    // 1000 x 5 bound / 10 requests
    expect(motor.contributionPerRequestMinor).toBe(500);
  });

  it("reads commission from the SOLD row, not from any quoted one", async () => {
    const r = await segmentValue(ctx);
    const motor = r.segments.find((s) => s.productId === "motor")!;
    // The losing 5000 quotes on the same requests must not enter the mean.
    expect(motor.commissionPerPolicyMinor).toBe(1000);
  });

  it("does not default a missing CAC to zero, and ranks the segment last", async () => {
    const r = await segmentValue(ctx, { cacPerRequestMinor: { "motor:web": 100 } });
    expect(r.evRanked).toBe(true);

    const motor = r.segments.find((s) => s.productId === "motor")!;
    expect(motor.evPerRequestMinor).toBe(400); // 500 contribution - 100 cac
    expect(motor.incomplete).toEqual([]);

    const health = r.segments.find((s) => s.productId === "health")!;
    expect(health.cacPerRequestMinor).toBeNull();
    expect(health.evPerRequestMinor).toBeNull();
    expect(health.incomplete).toContain("no_cac");

    // Complete first, incomplete last — even though health's contribution (200) is real.
    expect(r.segments[0]!.productId).toBe("motor");
    expect(r.segments[r.segments.length - 1]!.incomplete).not.toEqual([]);
  });

  it("keeps commission null rather than zero when nothing has bound", async () => {
    const r = await segmentValue(ctx, { cacPerRequestMinor: { "travel:app": 50 } });
    const travel = r.segments.find((s) => s.productId === "travel")!;
    expect(travel.bound).toBe(0);
    expect(travel.commissionPerPolicyMinor).toBeNull();
    expect(travel.contributionPerRequestMinor).toBeNull();
    expect(travel.incomplete).toContain("no_binds");
    expect(travel.evPerRequestMinor).toBeNull();
  });

  it("reports evRanked false when no CAC is supplied at all", async () => {
    const r = await segmentValue(ctx);
    expect(r.evRanked).toBe(false);
    expect(r.segments.every((s) => s.evPerRequestMinor === null)).toBe(true);
  });

  it("ignores requests outside the window", async () => {
    const old = request("motor", "web", "converted", NOW - 400 * DAY);
    await ctx.db.insert(schema.distQuoteRequests).values([old]);
    const r = await segmentValue(ctx, { days: 90 });
    const motor = r.segments.find((s) => s.productId === "motor")!;
    expect(motor.requests).toBe(10);
  });
});
