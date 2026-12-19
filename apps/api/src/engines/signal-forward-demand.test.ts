import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { beforeAll, describe, expect, it } from "vitest";
import { EntitlementsJson, PolicyJson, schema } from "@lyra/db";
import { permissionsForRole, seed, type Ctx } from "@lyra/core";
import { FLAT_BAND_PCT, MIN_PERIODS, forwardDemand } from "./signal-forward-demand.js";

// Forward demand reports a direction and its basis, never a probability.
//
// The tests that matter here are the ones about DECLINING to answer. Two periods is not a
// flat trend, it is an unmeasured one; a dimensional cut is not the grand total; and the
// absence of a confidence field is a design property, not an omission.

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
let seq = 0;

function snap(metricKey: string, period: string, value: number, dimsHash = "", grain = "month") {
  return {
    id: `ns_${seq++}`,
    tenantId: ctx.tenantId,
    metricKey,
    grain,
    period,
    dimsHash,
    value,
    ts: NOW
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
  const r = await seed(db as never, { password: "forward-demand-test-password-2026" });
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

  await ctx.db.insert(schema.northSnapshots).values([
    // falling: 100 -> 96 -> 88
    snap("renewal_retention", "2031-01", 100),
    snap("renewal_retention", "2031-02", 96),
    snap("renewal_retention", "2031-03", 88),
    // rising
    snap("quote_hit_rate", "2031-01", 50),
    snap("quote_hit_rate", "2031-02", 55),
    snap("quote_hit_rate", "2031-03", 60),
    // flat: 100 -> 101 -> 100
    snap("panel_response_rate", "2031-01", 100),
    snap("panel_response_rate", "2031-02", 101),
    snap("panel_response_rate", "2031-03", 100),
    // only two periods -> insufficient
    snap("quote_to_bind_rate", "2031-01", 20),
    snap("quote_to_bind_rate", "2031-02", 25),
    // a dimensional cut that must never be read as the total
    snap("renewal_retention", "2031-03", 5, "dims-motor")
  ]);
});

describe("forwardDemand", () => {
  it("reports a falling metric with its basis named", async () => {
    const r = await forwardDemand(ctx, { metrics: ["renewal_retention"], periods: 3 });
    const s = r.signals[0]!;
    expect(s.direction).toBe("falling");
    expect(s.changePct).toBe(-12); // (88-100)/100
    expect(s.statement).toContain("renewal_retention");
    expect(s.statement).toContain("2031-01 to 2031-03");
    expect(s.periods.map((p) => p.value)).toEqual([100, 96, 88]);
  });

  it("reports a rising metric", async () => {
    const r = await forwardDemand(ctx, { metrics: ["quote_hit_rate"], periods: 3 });
    expect(r.signals[0]!.direction).toBe("rising");
    expect(r.signals[0]!.changePct).toBe(20);
  });

  it("calls a move inside the flat band flat rather than a trend", async () => {
    const r = await forwardDemand(ctx, { metrics: ["panel_response_rate"], periods: 3 });
    const s = r.signals[0]!;
    expect(Math.abs(s.changePct!)).toBeLessThan(FLAT_BAND_PCT);
    expect(s.direction).toBe("flat");
  });

  it("declines to state a direction on two periods, and says why", async () => {
    const r = await forwardDemand(ctx, { metrics: ["quote_to_bind_rate"] });
    const s = r.signals[0]!;
    expect(s.direction).toBe("insufficient_history");
    // Not "flat". Unmeasured is a different claim from unchanged.
    expect(s.statement).toBeNull();
    expect(s.changePct).toBeNull();
  });

  it("reports no_data for a metric with no snapshots", async () => {
    const r = await forwardDemand(ctx, { metrics: ["not_a_metric"] });
    expect(r.signals[0]!.direction).toBe("no_data");
    expect(r.signals[0]!.periods).toEqual([]);
  });

  it("reads only the grand total, never a dimensional cut", async () => {
    const r = await forwardDemand(ctx, { metrics: ["renewal_retention"], periods: 3 });
    // The dims-motor row has value 5 and the same period; if it were read the last value
    // would be 5 and the direction would still be falling but by the wrong amount.
    expect(r.signals[0]!.periods.at(-1)).toEqual({ period: "2031-03", value: 88 });
  });

  it("carries no confidence figure, by shape", async () => {
    const r = await forwardDemand(ctx);
    for (const s of r.signals) {
      expect(Object.keys(s).sort()).toEqual(
        ["changePct", "direction", "grain", "metricKey", "periods", "statement"].sort()
      );
    }
  });

  it("requires at least MIN_PERIODS observations", async () => {
    expect(MIN_PERIODS).toBeGreaterThanOrEqual(3);
  });
});
