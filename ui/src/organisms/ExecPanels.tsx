import type { ExecSummaryBrief, ReleaseReadinessBrief } from "../../../src/domain/briefs";
import { useNow } from "../app/useNow";
import type { Resource } from "../app/useResource";
import { Badge, Figure, Meter } from "../atoms";
import {
  EXEC_VERDICT,
  execGateRows,
  milestoneForecast,
  readinessVerdict,
  spendModel,
} from "../lib/exec";
import { formatCount } from "../lib/format";
import { milestoneHref } from "../lib/routes";
import {
  Caveats,
  Notice,
  PanelHeader,
  RegionState,
  TaskLink,
  TrendDelta,
  VerdictBanner,
} from "../molecules";

const signedDays = (n: number) => `${Math.abs(Math.round(n * 10) / 10)} d`;

/** The answer to "will it land": one verdict, the three reasons, and the milestone it is about. */
export function ExecVerdictPanel({ resource }: { resource: Resource<ExecSummaryBrief> }) {
  return (
    <section aria-labelledby="exec-verdict-title" className="panel">
      <PanelHeader
        id="exec-verdict-title"
        title="Will the release land?"
        description="The verdict, why, and how it is moving."
      />
      <RegionState resource={resource} label="executive summary" skeletonLines={4}>
        {(brief) => {
          const view = EXEC_VERDICT[brief.verdict];
          const milestone = milestoneForecast(brief);
          return (
            <>
              <VerdictBanner label={view.label} tone={view.tone} reason={brief.headline}>
                {brief.reasons.length > 0 ? (
                  <ul className="evidence" aria-label="Why">
                    {brief.reasons.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                ) : null}
              </VerdictBanner>
              {!brief.snapshot.complete ? (
                <p className="notice notice--caution" role="alert">
                  This read is a lower bound: the project snapshot was cut short.
                </p>
              ) : null}
              <Caveats items={brief.caveats} />
              {milestone !== undefined ? (
                <dl className="figures exec__milestone">
                  <Figure
                    value={<a href={milestoneHref(milestone.number)}>{milestone.title}</a>}
                    label="Milestone"
                  />
                  <Figure value={milestone.due} label="Committed" />
                  <Figure value={milestone.forecast} label="Forecast" note={milestone.slip.text} />
                </dl>
              ) : (
                <p className="detail__sub">No milestone is being tracked.</p>
              )}
              <ul className="exec__trend" aria-label="Movement over the last 7 days">
                <li>
                  <span>Slip</span>{" "}
                  <TrendDelta
                    label="Slip"
                    delta={brief.trend?.slipDaysDelta7d}
                    goodWhen="down"
                    format={signedDays}
                    suffix="in 7 d"
                  />
                </li>
                <li>
                  <span>Scope added</span>{" "}
                  <TrendDelta
                    label="Scope added"
                    delta={brief.trend?.scopeAdded7d}
                    goodWhen="down"
                    format={formatCount}
                    suffix="items in 7 d"
                  />
                </li>
                <li>
                  <span>Throughput</span>{" "}
                  <TrendDelta
                    label="Throughput"
                    delta={brief.trend?.throughputDelta7d}
                    goodWhen="up"
                    format={formatCount}
                    suffix="in 7 d"
                  />
                </li>
              </ul>
            </>
          );
        }}
      </RegionState>
    </section>
  );
}

/** What the fleet has spent and whether the budget lasts until the milestone is due. */
export function SpendPanel({ resource }: { resource: Resource<ExecSummaryBrief> }) {
  const now = useNow();
  return (
    <section aria-labelledby="spend-title" className="panel">
      <PanelHeader
        id="spend-title"
        title="Spend"
        description="Token budget used, and whether it lasts until the milestone is due."
      />
      <RegionState resource={resource} label="spend" skeletonLines={3}>
        {(brief) => {
          const spend = spendModel(brief.spend, brief.milestone, now);
          return (
            <>
              <Meter
                percent={spend.percent}
                label={`Budget used, ${Math.round(spend.percent)} percent`}
                tone={spend.tone}
                caption={spend.usedLabel}
              />
              <p className={`spend__run spend__run--${spend.exhaustion.tone}`}>
                {spend.exhaustion.text}
              </p>
              <dl className="figures">
                <Figure value={spend.burn ?? "Unknown"} label="Burn" />
                <Figure value={spend.cost ?? "Unknown"} label="Cost per closed item" />
              </dl>
            </>
          );
        }}
      </RegionState>
    </section>
  );
}

/** Whether the release can go out: one verdict, then each gate with its count and worst blocker. */
export function ExecGatesPanel({
  resource,
  milestoneNumber,
}: {
  resource: Resource<ReleaseReadinessBrief>;
  /** The milestone the verdict is about, to link to its full gate list. */
  milestoneNumber?: number;
}) {
  return (
    <section aria-labelledby="exec-gates-title" className="panel">
      <PanelHeader
        id="exec-gates-title"
        title="Release gates"
        description="Scope, CI and review: what still holds the release."
      />
      <RegionState resource={resource} label="release gates" skeletonLines={3}>
        {(brief) => {
          const verdict = readinessVerdict(brief.readiness, brief.snapshot.complete);
          const rows = execGateRows(brief.readiness.gates);
          return (
            <>
              <p className="release__verdict">
                <Badge tone={verdict.tone}>{verdict.label}</Badge>{" "}
                <span className="num">{verdict.text}</span>
                {brief.readiness.milestone ? (
                  <span className="release__milestone">
                    {" "}
                    Milestone {brief.readiness.milestone}.
                  </span>
                ) : null}
              </p>
              {!brief.snapshot.complete ? (
                <Notice tone="caution">
                  This read is a lower bound: the project snapshot was cut short, so more blockers
                  may exist.
                </Notice>
              ) : null}
              <Caveats items={brief.caveats} />
              {rows.length > 0 ? (
                <ul className="gates" aria-label="Release gates">
                  {rows.map((row) => (
                    <li className="gates__item" key={row.gate}>
                      <Badge tone={row.tone}>{row.status}</Badge> {row.label}
                      {row.count > 0 ? (
                        <span className="item-meta">
                          {" "}
                          {row.count} {row.count === 1 ? "blocker" : "blockers"}
                          {row.worst !== undefined ? "; worst: " : ""}
                        </span>
                      ) : null}
                      {row.worst?.number !== undefined ? (
                        <TaskLink number={row.worst.number} />
                      ) : (
                        row.worst?.ref
                      )}
                      {row.worst !== undefined ? ` ${row.worst.reason}` : null}
                    </li>
                  ))}
                </ul>
              ) : null}
              {milestoneNumber !== undefined ? (
                <p className="detail__sub">
                  <a href={milestoneHref(milestoneNumber)}>Every blocker, by gate</a>
                </p>
              ) : null}
            </>
          );
        }}
      </RegionState>
    </section>
  );
}
