import { afterEach, describe, expect, it, vi } from "vitest";
import type { LoaderFunctionArgs } from "react-router";
import type { Env } from "../env";
import { incrementalitySummary, latentReasons, type Incrementality, type LatentCell } from "./signal.shared";
import { loader } from "./signal-demand";

const env = { ENVIRONMENT: "test", API_ORIGIN: "https://api.test", SESSION_COOKIE: "s" } as Env;

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(...replies: Response[]) {
  const urls: string[] = [];
  vi.stubGlobal("fetch", (input: URL | string) => {
    urls.push(String(input));
    const reply = replies[Math.min(urls.length - 1, replies.length - 1)] ?? new Response(null, { status: 204 });
    return Promise.resolve(reply.clone());
  });
  return urls;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const args = (query = ""): LoaderFunctionArgs =>
  ({
    request: new Request(`https://web.test/signal/demand${query}`),
    context: { get: () => ({ env, ctx: null }) },
    params: {}
  }) as unknown as LoaderFunctionArgs;

const demand = {
  cells: [],
  requestsConsidered: 12,
  unpricedConsidered: 4,
  floor: 20
};

const readout = (over: Partial<Incrementality> = {}): Incrementality => ({
  verdict: "underpowered",
  scope: "owned_outreach",
  treated: { eligible: 180, converted: 9, ratePct: 5 },
  holdout: { eligible: 20, converted: 1, ratePct: 5 },
  absoluteLiftPct: 5,
  relativeLiftPct: 111.1,
  zScore: 0.4,
  neededPerArm: 812,
  ...over
});

describe("demand screen", () => {
  it("asks both questions for the same window", async () => {
    const urls = stubFetch(json(demand), json(readout()));
    const loaded = await loader(args("?days=30"));
    expect(loaded.days).toBe(30);
    expect(urls.some((u) => u.includes("/v1/signal/demand/latent?days=30"))).toBe(true);
    expect(urls.some((u) => u.includes("/v1/signal/incrementality/readout?days=30"))).toBe(true);
    expect(loaded.demand.unpricedConsidered).toBe(4);
  });

  it("keeps the demand view when the readout is not permitted", async () => {
    // A role without spend read loses the study, not the page: the gaps the panel refused to
    // price are still the more urgent finding.
    stubFetch(json(demand), json({ title: "forbidden", status: 403, code: "forbidden" }, 403));
    const loaded = await loader(args());
    expect(loaded.incrementality).toBeNull();
    expect(loaded.demand.requestsConsidered).toBe(12);
  });

  it("clamps a window the caller asks for but the platform does not offer", async () => {
    stubFetch(json(demand), json(readout()));
    const loaded = await loader(args("?days=9999"));
    expect(loaded.days).toBeLessThanOrEqual(90);
  });
});

describe("incrementalitySummary", () => {
  it("shows no lift without a control group, whatever the numbers claim", () => {
    // The gate. A readout that says `no_holdout` cannot put a percentage on the screen even if
    // one arrived in the payload.
    const s = incrementalitySummary(readout({ verdict: "no_holdout", absoluteLiftPct: 12.5 }));
    expect(s.showsLift).toBe(false);
    expect(s.verdictKey).toBe("dem.v.no_holdout");
  });

  it("treats a measured loss as a warning and a young study as neither", () => {
    expect(incrementalitySummary(readout({ verdict: "lift_reversed" })).tone).toBe("warn");
    expect(incrementalitySummary(readout({ verdict: "underpowered" })).tone).toBe("neutral");
    expect(incrementalitySummary(readout({ verdict: "lift_proven" })).tone).toBe("accent");
  });
});

describe("latentReasons", () => {
  it("puts the providers' own wording first and their counts after it", () => {
    const cell: LatentCell = {
      productId: "prd_motor",
      channelId: "ch_web",
      requests: 40,
      unpriced: 30,
      unpricedRate: 75,
      suppressed: false,
      reasons: [
        { reason: "timeout", declineReason: null, count: 5 },
        { reason: "declined", declineReason: "Vehicle over 12 years", count: 20 }
      ]
    };
    expect(latentReasons(cell)).toBe("Vehicle over 12 years (20) · timeout (5)");
  });
});
