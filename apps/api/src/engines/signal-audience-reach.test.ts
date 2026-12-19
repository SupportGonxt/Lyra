import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";

import { beforeAll, describe, expect, it } from "vitest";
import { EntitlementsJson, PolicyJson, schema } from "@lyra/db";
import { permissionsForRole, seed, type Ctx } from "@lyra/core";
import { audienceOverlapFor, audienceReach } from "./signal-audience.js";

// The wrappers, over a real book.
//
// The core maths is covered by 55 targeting tests. What these check is the join: that the
// book read excludes erased customers, that the pack's protected axes never leak into a
// reach figure, and that suppression is applied to the intersection rather than leaving the
// API with a number it should not print.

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
const NOW = Date.UTC(2026, 3, 1, 9, 0, 0);
let seq = 0;

/** A customer with the given tags. `deleted` marks a soft-erased person. */
function person(tags: string[], deleted = false) {
  return {
    id: `cus_reach_${seq++}`,
    tenantId: ctx.tenantId,
    nameJson: JSON.stringify({ en: "Reach Fixture" }),
    tagsJson: JSON.stringify(tags),
    locale: "en",
    kycStatus: "verified",
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: deleted ? NOW : null
  };
}

beforeAll(async () => {
  client = createClient({ url: ":memory:" });
  for (const stmt of statements()) {
    try {
      await client.execute(stmt);
    } catch (e) {
      if (!/duplicate column name/i.test(String((e as Error).message))) throw e;
    }
  }
  const db = drizzle(client) as never;
  const r = await seed(db as never, { password: "audience-reach-test-password-2026" });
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

  // A book where every marginal is large and the intersections are not.
  //
  // Note the seed's own customer is in this book too — one tagged person in dubai,
  // ageband 25-34. Every expected figure below includes her, which is the point: the engine
  // reads the tenant's book, not the test's fixture, and a test that forgot her would be
  // asserting a book that does not exist.
  const rows = [
    ...Array.from({ length: 14 }, () => person(["region:dubai", "ageband:25-34", "language:en"])),
    ...Array.from({ length: 8 }, () => person(["region:dubai", "ageband:35-44", "language:en"])),
    ...Array.from({ length: 9 }, () => person(["region:sharjah", "ageband:25-34", "language:ar"])),
    ...Array.from({ length: 4 }, () => person(["region:sharjah", "ageband:45-54", "language:ar"])),
    // Erased people carrying the same tags: they must not inflate any figure.
    ...Array.from({ length: 25 }, () => person(["region:dubai", "ageband:25-34", "language:en"], true))
  ];
  await ctx.db.insert(schema.customers).values(rows);
}, 120_000);

describe("audienceReach over the book", () => {
  it("withholds an intersection the marginals would have reported", async () => {
    const r = await audienceReach(ctx, [
      { axis: "region", values: ["dubai"] },
      { axis: "ageband", values: ["25-34"] }
    ]);
    // Marginals: dubai 23, 25-34 24 (fixture + the seeded customer) -> ceiling 23, which is
    // what an implementation that reported the smallest marginal would have said.
    expect(r.ceiling).toBe(23);
    // The truth is 15, which is under the floor — so it is withheld rather than flagged. A
    // caller that ignored `suppressed` used to be handed all 15.
    expect(r.exact).toBeNull();
    expect(r.suppressed).toBe(true);
    expect(r.shareOfBook).toBeNull();
  });

  it("reports a selection that clears the floor", async () => {
    // The same book, asked something reportable: evidence that the count is measured and not
    // merely withheld from everything.
    const r = await audienceReach(ctx, [{ axis: "region", values: ["dubai"] }]);
    expect(r.exact).toBe(23);
    expect(r.suppressed).toBe(false);
  });

  it("suppresses an intersection below the floor even when the marginals clear it", async () => {
    const r = await audienceReach(ctx, [
      { axis: "region", values: ["dubai"] },
      { axis: "ageband", values: ["25-34"] }
    ], { floor: 20 });
    expect(r.suppressed).toBe(true);
    expect(r.shareOfBook).toBeNull();
  });

  it("excludes soft-deleted people from the book entirely", async () => {
    const r = await audienceReach(ctx, [{ axis: "region", values: ["dubai"] }], { floor: 1 });
    // 23 live in dubai (22 fixture + the seeded customer). The 25 erased ones would make
    // it 48.
    expect(r.exact).toBe(23);
  });

  it("never lets a protected axis reach anyone", async () => {
    const r = await audienceReach(ctx, [{ axis: "nationality", values: ["emirati"] }], { floor: 1 });
    expect(r.exact).toBe(0);
  });
});

describe("audienceOverlapFor over the book", () => {
  it("shows the union is smaller than the sum, which is what a plan must use", async () => {
    const o = await audienceOverlapFor(
      ctx,
      [{ axis: "region", values: ["dubai"] }],
      [{ axis: "ageband", values: ["25-34"] }],
      { floor: 5 }
    );
    expect(o.aExact).toBe(23);
    expect(o.bExact).toBe(24);
    expect(o.both).toBe(15);
    // Summing says 47; the union is 32.
    expect(o.aExact + o.bExact).toBe(47);
    expect(o.both + o.onlyA + o.onlyB).toBe(32);
    expect(o.aCoveredByB).toBeCloseTo(15 / 23, 5);
  });
});
