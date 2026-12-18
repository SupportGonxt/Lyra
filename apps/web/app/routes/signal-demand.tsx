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
  type LatentCell,
  type LatentDemand
} from "./signal.shared";

// Two questions the spend-led views cannot answer. Latent demand is the panel saying "we don't
// write that risk" — a product-market gap, not a funnel problem, and only visible when a request
// goes out and nobody prices it. Incrementality is the difference between reaching people and
// causing something: measured against a withheld group, never against last month.
//
// Read-only on purpose. A screen that could edit the holdout share would let someone widen the
// study after seeing the numbers, which is how a lift gets manufactured.

const emptyDemand = (): LatentDemand => ({ cells: [], requestsConsidered: 0, unpricedConsidered: 0, floor: 20 });

export async function loader({ request, context }: LoaderFunctionArgs) {
  const env = context.get(cloudflare).env;
  const url = new URL(request.url);
  const days = windowDays(url.searchParams.get("days"));

  const [demand, incrementality] = await Promise.all([
    safe(
      () => api<LatentDemand>(`/v1/signal/demand/latent?days=${days}`, { env, request }),
      emptyDemand()
    ),
    // Absent for a role without spend read is not an error: the page still has the demand view.
    safe(() => api<Incrementality>(`/v1/signal/incrementality/readout?days=${days}`, { env, request }), null)
  ]);

  return { days, demand, incrementality };
}

export default function DemandScreen() {
  const loaded = useLoaderData<typeof loader>();
  const shell = useSignalSessionData();
  const l = labelsIn(shell?.locale ?? "en", shell?.domainPack);
  const { demand, incrementality } = loaded;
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
