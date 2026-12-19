import { Link, useLoaderData, type LoaderFunctionArgs } from "react-router";
import { Badge, Card, EmptyState, KPIWall, NoData, Stat, Table, type Column } from "@lyra/ui";
import { api } from "../api.server";
import { cloudflare } from "../context";
import { useSignalSessionData } from "./signal-shell";
import {
  WINDOWS,
  incrementalitySummary,
  labelsIn,
  latentReasons,
  safe,
  windowDays,
  type Incrementality,
  type IncrementalityArm,
  type Label,
  type LatentCell,
  type LatentDemand,
  type SegmentCell,
  type SegmentReadoutResponse
} from "./signal.shared";

// Two questions the spend-led views cannot answer. Latent demand is the panel saying "we don't
// write that risk" — a product-market gap, not a funnel problem, and only visible when a request
// goes out and nobody prices it. Incrementality is the difference between reaching people and
// causing something: measured against a withheld group, never against last month.
//
// Read-only on purpose. A screen that could edit the holdout share would let someone widen the
// study after seeing the numbers, which is how a lift gets manufactured.

const emptyDemand = (): LatentDemand => ({ cells: [], requestsConsidered: 0, unpricedConsidered: 0, floor: 20 });
const emptySegments = (): SegmentReadoutResponse => ({ segment: "reason", cells: [] });

export async function loader({ request, context }: LoaderFunctionArgs) {
  const env = context.get(cloudflare).env;
  const url = new URL(request.url);
  const days = windowDays(url.searchParams.get("days"));

  const [demand, incrementality, segments] = await Promise.all([
    safe(
      () => api<LatentDemand>(`/v1/signal/demand/latent?days=${days}`, { env, request }),
      emptyDemand()
    ),
    // Absent for a role without spend read is not an error: the page still has the demand view.
    safe(() => api<Incrementality>(`/v1/signal/incrementality/readout?days=${days}`, { env, request }), null),
    // The per-reason cut (ADR-0131 §5) rides the durable assignment log. A failing or forbidden
    // slice must not take the tab down — empty cells render the honest collecting-data state.
    safe(
      () => api<SegmentReadoutResponse>(`/v1/signal/incrementality/readout?segment=reason&days=${days}`, { env, request }),
      emptySegments()
    )
  ]);

  return { days, demand, incrementality, segments };
}

export default function DemandScreen() {
  const loaded = useLoaderData<typeof loader>();
  const shell = useSignalSessionData();
  const l = labelsIn(shell?.locale ?? "en", shell?.domainPack);
  const { demand, incrementality, segments } = loaded;
  const summary = incrementality ? incrementalitySummary(incrementality) : null;

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="page-title">{l("dem.title")}</h1>
          <p className="max-w-prose font-ui text-13 text-muted">{l("dem.lede")}</p>
        </div>
        <nav aria-label={l("growth.window")} className="flex items-center gap-2">
          {WINDOWS.map((days) => (
            <Link key={days} to={`/signal/demand?days=${days}`} aria-current={loaded.days === days ? "page" : undefined}>
              <Badge tone={loaded.days === days ? "accent" : "neutral"}>{l("days", { n: String(days) })}</Badge>
            </Link>
          ))}
        </nav>
      </header>

      <KPIWall>
        <Stat label={l("dem.requests")} value={demand.requestsConsidered.toLocaleString(shell?.locale ?? "en")} />
        <Stat label={l("dem.unpriced")} value={demand.unpricedConsidered.toLocaleString(shell?.locale ?? "en")} />
        <Stat label={l("dem.floor")} value={String(demand.floor)} hint={l("dem.suppressedHint", { n: String(demand.floor) })} />
      </KPIWall>

      <Card title={l("dem.caption")} description={l("dem.rate")}>
        {demand.cells.length === 0 ? (
          <EmptyState title={l("dem.empty")} body={l("dem.emptyBody")} className="mt-4" />
        ) : (
          <Table
            className="mt-4"
            caption={l("dem.caption")}
            captionHidden
            rowKey={(cell) => `${cell.productId}:${cell.channelId}`}
            rows={demand.cells}
            columns={cellColumns(l, demand.floor)}
          />
        )}
      </Card>

      {incrementality && summary ? (
        <Card title={l("dem.incTitle")} description={l("dem.incLede")}>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Badge tone={summary.tone === "accent" ? "accent" : summary.tone === "warn" ? "danger" : "neutral"}>
              {l(summary.verdictKey)}
            </Badge>
            <span className="font-ui text-13 text-muted">{l("dem.scope")}</span>
          </div>

          <KPIWall className="mt-4">
            <Stat
              label={l("dem.treated")}
              value={incrementality.treated.eligible.toLocaleString(shell?.locale ?? "en")}
              hint={`${incrementality.treated.converted.toLocaleString(shell?.locale ?? "en")} ${l("binds")}${incrementality.treated.ratePct !== null ? ` · ${incrementality.treated.ratePct}%` : ""}`}
            />
            <Stat
              label={l("dem.holdout")}
              value={incrementality.holdout.eligible.toLocaleString(shell?.locale ?? "en")}
              hint={`${incrementality.holdout.converted.toLocaleString(shell?.locale ?? "en")} ${l("binds")}${incrementality.holdout.ratePct !== null ? ` · ${incrementality.holdout.ratePct}%` : ""}`}
            />
            <Stat
              label={l("dem.lift")}
              value={
                summary.showsLift && incrementality.absoluteLiftPct !== null ? (
                  `${incrementality.absoluteLiftPct > 0 ? "+" : ""}${incrementality.absoluteLiftPct.toFixed(1)}%`
                ) : (
                  <NoData reason={l(summary.verdictKey)} />
                )
              }
            />
            <Stat
              label={l("dem.z")}
              value={
                incrementality.zScore === null ? (
                  <NoData reason={l(summary.verdictKey)} />
                ) : (
                  incrementality.zScore.toFixed(2)
                )
              }
            />
            <Stat
              label={l("dem.needed")}
              value={incrementality.neededPerArm === null ? l("none") : incrementality.neededPerArm.toLocaleString(shell?.locale ?? "en")}
            />
          </KPIWall>

          {incrementality.verdict === "no_holdout" ? (
            <p className="mt-4 font-ui text-13 text-muted">{l("dem.noHoldoutAction")}</p>
          ) : null}
        </Card>
      ) : null}

      {/* The segment cut shares the global readout's permission (signal:spend:read); when the
          global study is absent for a role, the cut is too — hide both rather than show a
          collecting state that is really a refusal. */}
      {incrementality ? <SegmentUpliftCard cells={segments.cells} l={l} locale={shell?.locale ?? "en"} /> : null}

      <footer className="flex flex-wrap gap-4">
        <Link to="/signal/cockpit" className="font-ui text-13 text-accent underline-offset-2 hover:underline">
          {l("dem.openCockpit")}
        </Link>
      </footer>
    </div>
  );
}

function cellColumns(l: ReturnType<typeof labelsIn>, floor: number): Array<Column<LatentCell>> {
  return [
    { key: "product", header: l("product"), render: (cell) => cell.productId },
    { key: "channel", header: l("channel"), render: (cell) => cell.channelId },
    { key: "requests", header: l("dem.requests"), numeric: true, render: (cell) => cell.requests.toLocaleString() },
    { key: "unpriced", header: l("dem.unpriced"), numeric: true, render: (cell) => cell.unpriced.toLocaleString() },
    { key: "rate", header: l("dem.rate"), numeric: true, render: (cell) => `${cell.unpricedRate}%` },
    {
      key: "reasons",
      header: l("dem.reasons"),
      // A suppressed cell still appears. Dropping it would erase a real gap; printing its
      // reasons would describe the handful of people behind them.
      render: (cell) =>
        cell.suppressed ? (
          <span title={l("dem.suppressedHint", { n: String(floor) })}>
            <Badge tone="neutral">{l("dem.suppressed")}</Badge>
          </span>
        ) : (
          latentReasons(cell) || <NoData reason={l("none")} />
        )
    }
  ];
}

/**
 * The per-segment readout (ADR-0131 §5): a stable `lift_reversed` is surfaced, not silent — an
 * alert for the operator to pause and review, never an automatic stop and never a negative rank
 * weight. Read-only like the rest of this screen. The verdict vocabulary is the shared `dem.v.*`
 * one; this card never invents a verdict word of its own.
 */
export function SegmentUpliftCard({ cells, l, locale }: { cells: SegmentCell[]; l: Label; locale: string }) {
  return (
    <Card title={l("dem.segTitle")} description={l("dem.segLede")}>
      {cells.length === 0 ? (
        <EmptyState title={l("dem.segEmpty")} body={l("dem.segEmptyBody")} className="mt-4" />
      ) : (
        <Table
          className="mt-4"
          caption={l("dem.segTitle")}
          captionHidden
          rowKey={(cell) => cell.key}
          rows={cells}
          columns={segmentColumns(l, locale)}
        />
      )}
    </Card>
  );
}

function segmentColumns(l: Label, locale: string): Array<Column<SegmentCell>> {
  const arm = (a: IncrementalityArm): string =>
    `${a.eligible.toLocaleString(locale)} → ${a.converted.toLocaleString(locale)}${a.ratePct !== null ? ` · ${a.ratePct}%` : ""}`;
  return [
    { key: "reason", header: l("dem.segReason"), render: (cell) => cell.key },
    { key: "treated", header: l("dem.treated"), numeric: true, render: (cell) => arm(cell.treated) },
    { key: "holdout", header: l("dem.holdout"), numeric: true, render: (cell) => arm(cell.holdout) },
    {
      key: "lift",
      header: l("dem.lift"),
      numeric: true,
      // The same gate as the global card, per cell: no lift figure without a control group.
      render: (cell) => {
        const s = incrementalitySummary(cell);
        return s.showsLift && cell.absoluteLiftPct !== null ? (
          `${cell.absoluteLiftPct > 0 ? "+" : ""}${cell.absoluteLiftPct.toFixed(1)}%`
        ) : (
          <NoData reason={l(s.verdictKey)} />
        );
      }
    },
    {
      key: "verdict",
      header: l("dem.verdict"),
      render: (cell) => {
        const s = incrementalitySummary(cell);
        return (
          <span className="flex flex-col items-start gap-1">
            <Badge tone={s.tone === "accent" ? "accent" : s.tone === "warn" ? "danger" : "neutral"}>
              {l(s.verdictKey)}
            </Badge>
            {segmentNote(cell, l, locale)}
          </span>
        );
      }
    }
  ];
}

/** The operator-facing line under the verdict: an alert on a measured loss, the honest gap on a
 *  young study, a neutral collecting state when there is no comparison to make. */
function segmentNote(cell: SegmentCell, l: Label, locale: string) {
  if (cell.verdict === "lift_reversed") {
    return (
      <span role="alert" className="font-ui text-13 text-danger">
        {l("dem.segAlert")}
      </span>
    );
  }
  if (cell.verdict === "underpowered" && cell.neededPerArm !== null) {
    return (
      <span className="font-ui text-13 text-muted">
        {l("dem.segNeeds", { n: cell.neededPerArm.toLocaleString(locale) })}
      </span>
    );
  }
  if (cell.verdict === "no_holdout" || cell.verdict === "no_demand") {
    return <span className="font-ui text-13 text-muted">{l("dem.segCollecting")}</span>;
  }
  return null;
}
