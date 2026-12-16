import type { BriefDecision, TrendsBrief } from "../../../src/domain/briefs";
import { useWriteGate } from "../app/useInsightWrites";
import { useNow } from "../app/useNow";
import type { Resource } from "../app/useResource";
import { Badge } from "../atoms";
import { collectDecisions, trendRows } from "../lib/exec";
import type { AttentionModel } from "../lib/models";
import { forecastRows } from "../lib/orchestrator";
import { issueNumberOf } from "../lib/related";
import type { UiRole } from "../lib/roles";
import { insightHref } from "../lib/routes";
import {
  AgentLink,
  Caveats,
  DecisionCard,
  EvidenceList,
  NextCalls,
  Notice,
  PanelHeader,
  RegionState,
  Sparkline,
  TaskLink,
  TrendDelta,
} from "../molecules";
import { InsightControls } from "./InsightGroups";

/**
 * Forecasts before trouble: each says what will break, when, why, and carries the call that
 * prevents it plus ack/snooze. `types` narrows which forecasts this panel owns.
 */
export function ForecastPanel({
  audience,
  resource,
  id,
  title,
  description,
  types,
  emptyTitle = "No forecast warns of trouble",
  emptyText = "Nothing is projected to breach soon.",
}: {
  /** The role whose forecasts these are; acknowledgements are recorded as this role. */
  audience: UiRole;
  resource: Resource<AttentionModel>;
  id: string;
  title: string;
  description: string;
  types?: readonly string[];
  emptyTitle?: string;
  emptyText?: string;
}) {
  const now = useNow();
  const disabledReason = useWriteGate();
  return (
    <section aria-labelledby={id} className="panel">
      <PanelHeader id={id} title={title} description={description} />
      <RegionState
        resource={resource}
        label={title}
        skeletonLines={3}
        empty={(model) =>
          forecastRows(model.items, now, types).length === 0 ? (
            <>
              <p className="region__title">{emptyTitle}</p>
              <p className="region__text">{emptyText}</p>
            </>
          ) : undefined
        }
      >
        {(model) => (
          <ol className="forecasts">
            {forecastRows(model.items, now, types).map((row) => {
              const taskNumber = issueNumberOf(row.insight.subject);
              return (
                <li className="forecast" key={row.id}>
                  <p className="forecast__head">
                    <Badge tone={row.severity}>{row.severity}</Badge>
                    <a className="forecast__headline" href={insightHref(row.id)}>
                      {row.headline}
                    </a>
                  </p>
                  <p className="forecast__when">
                    {row.imminent ? <Badge tone="bad">Within the hour</Badge> : null}
                    <span>{row.breach}</span>
                  </p>
                  <p className="forecast__meta">
                    {taskNumber !== undefined ? (
                      <TaskLink number={taskNumber} title={row.insight.subject.title} />
                    ) : row.insight.subject.kind === "agent" ? null : (
                      <span>{row.subject.ref}</span>
                    )}
                    {row.agentIds.map((agentId) => (
                      <AgentLink key={agentId} id={agentId} />
                    ))}
                  </p>
                  <EvidenceList items={row.evidence} />
                  <NextCalls calls={row.calls} label="Call that prevents it" />
                  <details className="table__details">
                    <summary>Acknowledge or snooze</summary>
                    <InsightControls
                      insight={row.insight}
                      actingAs={audience}
                      disabledReason={disabledReason}
                      onChanged={resource.reload}
                    />
                  </details>
                </li>
              );
            })}
          </ol>
        )}
      </RegionState>
    </section>
  );
}

/**
 * Every decision waiting on this role, once: the ones insights carry and the brief's own,
 * soonest deadline first. Nothing is decided here; each option names the call that does it.
 */
export function DecisionsPanel({
  attention,
  briefDecisions,
  id,
  title = "Decisions needed",
  description = "Each one names who decides, by when, and what every option costs.",
}: {
  attention: Resource<AttentionModel>;
  briefDecisions?: readonly BriefDecision[];
  id: string;
  title?: string;
  description?: string;
}) {
  return (
    <section aria-labelledby={id} className="panel">
      <PanelHeader id={id} title={title} description={description} />
      <RegionState
        resource={attention}
        label={title}
        skeletonLines={3}
        empty={(model) =>
          collectDecisions(briefDecisions ?? [], model.items).length === 0 ? (
            <>
              <p className="region__title">No decision is waiting on you</p>
              <p className="region__text">
                When a risk needs a choice, it appears here with its options.
              </p>
            </>
          ) : undefined
        }
      >
        {(model) => (
          <div className="decisions">
            {collectDecisions(briefDecisions ?? [], model.items).map(({ decision, insightId }) => (
              <div className="decisions__item" key={decision.question}>
                <DecisionCard decision={decision} />
                {insightId !== undefined ? (
                  <p className="decisions__source">
                    <a href={insightHref(insightId)}>See the evidence behind this</a>
                  </p>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </RegionState>
    </section>
  );
}

/** Direction of travel for the numbers a manager steers by; "no comparison yet" when history is short. */
export function TrendsPanel({
  resource,
  id,
  title = "Trends",
  description = "Compared with the first half of the period.",
}: {
  resource: Resource<TrendsBrief>;
  id: string;
  title?: string;
  description?: string;
}) {
  return (
    <section aria-labelledby={id} className="panel">
      <PanelHeader id={id} title={title} description={description} />
      <RegionState resource={resource} label={title.toLowerCase()} skeletonLines={4}>
        {(brief) => (
          <>
            {brief.series.length < 2 ? (
              <Notice>
                Only {brief.series.length === 0 ? "no days" : "one day"} of history is recorded so
                far, so there is nothing to compare yet.
              </Notice>
            ) : null}
            <Caveats items={brief.caveats} />
            <ul className="trends">
              {trendRows(brief).map((row) => (
                <li className="trends__row" key={row.key}>
                  <span className="trends__label">{row.label}</span>
                  <span className="trends__latest num">{row.latest ?? "No data"}</span>
                  <Sparkline
                    values={row.values}
                    label={`${row.label} over ${brief.periodDays} days`}
                    format={row.format}
                  />
                  <TrendDelta
                    label={row.label}
                    delta={row.delta}
                    goodWhen={row.goodWhen}
                    format={row.format}
                    suffix={`over ${brief.periodDays} d`}
                  />
                </li>
              ))}
            </ul>
          </>
        )}
      </RegionState>
    </section>
  );
}
