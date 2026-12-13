import { createClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema, shariahCertified, TakafulJson } from "@lyra/db";
import { seed } from "../seed.js";
import type { CoreDb } from "../context.js";

// The other seed tests pin the clock (`now: T0`) so their offsets are exact. This one does the
// opposite on purpose: it seeds with the **default** clock and asks whether the demo is still
// alive today.
//
// It is a regression guard for a class of bug that is invisible to every other test. Every
// forward-facing date in the demo used to be measured from T0 (2026-01-06), so the seed showed
// live data only in the weeks after the epoch and then decayed silently: nobody asserts on
// "this quote has not expired yet", so no test went red. The Shariah certificate was found by
// accident, four days after it lapsed. The rest were still dead and unnoticed — the only quote
// had expired on 2026-01-20, the renewing policy left the 45-day window on 2026-01-26, and the
// NBO proposal was swept as expired on 2026-02-05.

const MIGRATIONS = join(import.meta.dirname, "..", "..", "..", "db", "migrations");

function statements(): string[] {
  return readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .flatMap((f) => readFileSync(join(MIGRATIONS, f), "utf8").split("--> statement-breakpoint"))
    .map((s) => s.trim())
    .filter(Boolean);
}

/** renewals.ts discovers work 45 days out; a policy must end inside that window to be seen. */
const RENEWAL_WINDOW_DAYS = 45;
const DAY = 86_400_000;

let db: CoreDb;
let tenantId: string;

beforeEach(async () => {
  const client: Client = createClient({ url: ":memory:" });
  for (const sql of statements()) await client.execute(sql);
  db = drizzle(client) as unknown as CoreDb;
  // No `now`: the seed takes the wall clock, exactly as a fresh demo install does.
  tenantId = (await seed(db, { password: "freshness-test-password-2026" })).tenantId;
});

describe("the demo is still live when it is seeded today", () => {
  it("has a quote that has not expired", async () => {
    const requests = await db.select().from(schema.distQuoteRequests);
    expect(requests.length).toBeGreaterThan(0);
    const live = requests.filter((r) => r.expiresAt !== null && r.expiresAt > Date.now());
    // The shop showed nothing but an expired quote for eleven months.
    expect(live.length).toBeGreaterThan(0);
  });

  it("has quoted prices that are still valid", async () => {
    // `distQuoteResponses.validUntil` is what the shopper is promised: "this price holds until".
    // Pinned to T0 it read 2026-01-20 for eleven months, so every price in the demo was stale.
    const responses = await db.select().from(schema.distQuoteResponses);
    expect(responses.length).toBeGreaterThan(0);
    const valid = responses.filter((r) => r.validUntil !== null && r.validUntil > Date.now());
    expect(valid.length).toBeGreaterThan(0);
  });

  it("has a policy inside the renewal window, so renewals have work to do", async () => {
    const policies = await db.select().from(schema.axisPolicies).where(eq(schema.axisPolicies.tenantId, tenantId));
    const renewing = policies.filter(
      (p) => p.endAt >= Date.now() && p.endAt <= Date.now() + RENEWAL_WINDOW_DAYS * DAY
    );
    // `renewals.ts` requires `endAt >= now`; once the only renewing policy slipped into the
    // past, the renewal engine found nothing and `orbit.renewal.due` never fired again.
    expect(renewing.length).toBeGreaterThan(0);
  });

  it("has a next-best-offer that the expiry sweep will not collect", async () => {
    const offers = await db.select().from(schema.distNextBestOffers);
    expect(offers.length).toBeGreaterThan(0);
    const open = offers.filter((o) => o.state === "proposed" || o.state === "surfaced");
    expect(open.length).toBeGreaterThan(0);
    // `nbo.ts` sweeps with `lte(expiresAt, now)`, so a null is not swept — but it is also not a
    // live offer. Assert on the ones that carry a date, and that none has passed.
    expect(open.every((o) => o.expiresAt === null || o.expiresAt > Date.now())).toBe(true);
    expect(open.some((o) => o.expiresAt !== null)).toBe(true);
  });

  it("has a Shariah certificate that is current, not merely certified", async () => {
    const products = await db.select().from(schema.products);
    const takaful = products.find((p) => p.structure === "takaful")!;
    expect(takaful).toBeDefined();
    const json = TakafulJson.parse(JSON.parse(takaful.takafulJson!));
    // `state: "certified"` was true the whole time; `current` is what the ledger precondition
    // reads, and it lapsed on 2026-12-07.
    expect(shariahCertified(json, Date.now())).toBe(true);
  });
});
