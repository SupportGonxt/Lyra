import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LoaderFunctionArgs } from "react-router";
import type { Env } from "../env";
import {
  incrementalitySummary,
  labelsIn,
  latentReasons,
  type Incrementality,
  type LatentCell,
  type SegmentCell,
  type SegmentReadoutResponse
} from "./signal.shared";
import { SegmentUpliftCard, loader } from "./signal-demand";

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

/* --------------------------------------- per-reason segment cut (ADR-0131 §5, spec §5) */

const segmentCell = (over: Partial<SegmentCell> = {}): SegmentCell => ({
  ...readout(),
  key: "whitespace",
  source: "log",
  ...over
});

const segmented = (cells: SegmentCell[]): SegmentReadoutResponse => ({ segment: "reason", cells });

describe("demand screen: per-reason segment cut", () => {
  it("asks the segment cut for the same window and passes its cells through", async () => {
    const urls = stubFetch(json(demand), json(readout()), json(segmented([segmentCell()])));
    const loaded = await loader(args("?days=30"));
    expect(urls.some((u) => u.includes("/v1/signal/incrementality/readout?segment=reason&days=30"))).toBe(true);
    expect(loaded.segments.cells[0]?.key).toBe("whitespace");
    expect(loaded.segments.cells[0]?.treated).toEqual({ eligible: 180, converted: 9, ratePct: 5 });
    expect(loaded.segments.cells[0]?.verdict).toBe("underpowered");
  });

  it("keeps the whole tab when the segment cut fails", async () => {
    // A failing (or forbidden) slice must not take the tab down: demand + the global study
    // remain, and empty cells render the honest collecting-data state.
    stubFetch(json(demand), json(readout()), json({ title: "boom", status: 500, code: "internal" }, 500));
    const loaded = await loader(args());
    expect(loaded.segments.cells).toEqual([]);
    expect(loaded.demand.requestsConsidered).toBe(12);
    expect(loaded.incrementality).not.toBeNull();
  });
});

// The suite is deliberately DOM-free (see north-shell.test.tsx): static markup, string
// assertions. Nothing below depends on a post-mount effect.
const cardMarkup = (cells: SegmentCell[]): string =>
  renderToStaticMarkup(<SegmentUpliftCard cells={cells} l={labelsIn("en")} locale="en" />);

describe("SegmentUpliftCard", () => {
  it("renders the real per-segment fields — reason key, both arms, lift, verdict", () => {
    const html = cardMarkup([
      segmentCell({
        key: "whitespace",
        verdict: "lift_proven",
        treated: { eligible: 412, converted: 37, ratePct: 10 },
        holdout: { eligible: 388, converted: 19, ratePct: 4.9 },
        absoluteLiftPct: 5.1,
        zScore: 2.4,
        neededPerArm: null
      }),
      segmentCell({ key: "renewal_due", verdict: "underpowered", neededPerArm: 812 })
    ]);
    expect(html).toContain("whitespace");
    expect(html).toContain("renewal_due");
    expect(html).toContain("412");
    expect(html).toContain("37");
    expect(html).toContain("10%");
    expect(html).toContain("388");
    expect(html).toContain("19");
    expect(html).toContain("4.9%");
    expect(html).toContain("+5.1%");
    expect(html).toContain("Lift proven");
    // Semantic table: real column headers, scoped for assistive tech (the ui Table's markup).
    expect(html).toContain("<th");
    expect(html).toContain('scope="col"');
  });

  it("reads a measured loss as an operator alert in words — never an automatic action", () => {
    const html = cardMarkup([
      segmentCell({ verdict: "lift_reversed", absoluteLiftPct: -2.5, zScore: -2.2, neededPerArm: null })
    ]);
    expect(html).toContain("Lower than the withheld group"); // verdict conveyed by text, not colour alone
    expect(html).toContain("may be hurting");
    expect(html).toContain("pause and review");
    expect(html).toContain("nothing stops automatically");
    expect(html).toContain("text-danger"); // the repo's alert styling (claim-detail precedent)
    expect(html).toContain('role="alert"');
  });

  it("shows an underpowered segment what it still needs, honestly", () => {
    const html = cardMarkup([segmentCell({ verdict: "underpowered", neededPerArm: 812 })]);
    expect(html).toContain("Too few people to call it");
    expect(html).toContain("812");
    expect(html).not.toContain("may be hurting");
  });

  it("renders no_holdout and absent cells as a neutral collecting state, not an error", () => {
    const html = cardMarkup([
      segmentCell({ verdict: "no_holdout", absoluteLiftPct: null, zScore: null, neededPerArm: null })
    ]);
    expect(html).toContain("Collecting data");
    expect(html).toContain("No holdout configured");
    expect(html).not.toContain("text-danger");
    expect(cardMarkup([])).toContain("No segments yet");
  });
});
