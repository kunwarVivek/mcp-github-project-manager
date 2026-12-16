import type { DashboardMilestone } from "../../../src/domain/dashboard/api";
import { useInsights, useMilestone, useMilestoneReadiness } from "../app/data";
import { useNow } from "../app/useNow";
import { Badge, Meter } from "../atoms";
import { gateModels, milestoneForecast, scopeChange } from "../lib/milestoneDetail";
import { blockedCauseViews, sprintGroupViews } from "../lib/pm";
import { aboutMilestone } from "../lib/related";
import { taskHref } from "../lib/routes";
import {
  Caveats,
  GroupedList,
  KeyValueList,
  Notice,
  PanelHeader,
  RegionState,
  VerdictBanner,
} from "../molecules";
import { InsightGroups } from "../organisms";

function ForecastPanel({ detail }: { detail: DashboardMilestone }) {
  const now = useNow();
  const forecast = milestoneForecast(detail, now);
  return (
    <section className="panel" aria-labelledby="ms-forecast">
      <PanelHeader
        id="ms-forecast"
        title={detail.metrics.title}
        description="Forecast against the due date."
      />
      <VerdictBanner label={forecast.label} tone={forecast.tone} reason={forecast.rationale}>
        <KeyValueList
          items={[
            { label: "Due", value: forecast.due },
            { label: "Forecast", value: forecast.projected },
            { label: "Pace", value: forecast.pace },
            { label: "Progress", value: forecast.progress },
          ]}
        />
        <Meter
          percent={forecast.percent}
          tone={forecast.tone}
          label="Milestone progress"
          caption={`${Math.round(forecast.percent)}%`}
        />
      </VerdictBanner>
      <Caveats items={detail.caveats} />
    </section>
  );
}

function GatesPanel({ number }: { number: number }) {
  const readiness = useMilestoneReadiness(number);
  return (
    <section className="panel" aria-labelledby="ms-gates">
      <PanelHeader
        id="ms-gates"
        title="Release gates"
        description="What stands between this milestone and a release, by gate."
      />
      <RegionState resource={readiness} label="release gates" skeletonLines={4}>
        {(brief) => {
          const gates = gateModels(brief.readiness);
          return (
            <>
              <p>
                <span>
                  {brief.readiness.verdict === "ready" ? (
                    <Badge tone="good">Ready to release</Badge>
                  ) : brief.readiness.verdict === "blocked" ? (
                    <Badge tone="bad">Not ready</Badge>
                  ) : (
                    <Badge tone="warn">Readiness not established</Badge>
                  )}
                </span>
              </p>
              {!brief.snapshot.complete ? (
                <Notice tone="caution">
                  This read is a lower bound: the project snapshot was cut short, so more blockers
                  may exist.
                </Notice>
              ) : null}
              <Caveats items={brief.caveats} />
              <ul className="gates" aria-label="Gates">
                {gates.map((g) => (
                  <li className="gates__item" key={g.gate}>
                    <span>{g.title}</span>
                    <Badge tone={g.tone}>{g.statusLabel}</Badge>
                  </li>
                ))}
              </ul>
              <GroupedList
                groups={gates.map((g) => ({
                  key: g.gate,
                  title: g.title,
                  total: g.blockers.length + g.more,
                  items: g.blockers,
                }))}
                itemKey={(b) => `${b.ref}:${b.reason}`}
                renderItem={(b) => (
                  <>
                    <span className="item-ref">{b.ref}</span> {b.reason}
                  </>
                )}
                empty="No open item blocks a gate."
              />
            </>
          );
        }}
      </RegionState>
    </section>
  );
}

function ItemsPanel({ detail }: { detail: DashboardMilestone }) {
  const items = detail.items;
  return (
    <section className="panel" aria-labelledby="ms-items">
      <PanelHeader
        id="ms-items"
        title="Open items by state"
        description="Where each open item is stuck; the ones that need a decision first."
      />
      {items === undefined ? (
        <p className="grouped__empty">No item list: no project is known for this milestone.</p>
      ) : (
        <>
          <p className="detail__sub">
            {items.counts.open} open, {items.counts.closed} closed of {items.counts.total}.
          </p>
          {items.truncated ? (
            <Notice tone="caution">
              A list was cut at its cap; counts are exact, lists are not complete.
            </Notice>
          ) : null}
          <Caveats items={items.caveats} />
          <GroupedList
            groups={sprintGroupViews(items.groups).map((g) => ({
              key: g.key,
              title: g.title,
              note: g.note,
              items: g.items,
            }))}
            itemKey={(i) => String(i.number)}
            renderItem={(i) => (
              <>
                <a href={taskHref(i.number)}>
                  #{i.number} {i.title}
                </a>
                <span className="item-meta">
                  {" "}
                  {i.owner === undefined ? "unowned" : `@${i.owner}`}, {i.age}
                  {i.reason === undefined ? "" : `, ${i.reason}`}
                </span>
              </>
            )}
            empty="No open items."
          />
        </>
      )}
    </section>
  );
}

function ChainsPanel({ detail }: { detail: DashboardMilestone }) {
  const chains = blockedCauseViews(detail.items?.blockedByCause ?? []);
  return (
    <section className="panel" aria-labelledby="ms-chains">
      <PanelHeader
        id="ms-chains"
        title="Blocked chains"
        description="One group per root cause, with everything it holds up."
      />
      <GroupedList
        groups={chains.map((c) => ({
          key: c.key,
          title: c.root,
          note: `${c.cause}${c.owner === undefined ? "" : `, owner ${c.owner}`}`,
          items: c.blocked,
        }))}
        itemKey={(b) => String(b.number)}
        renderItem={(b) => (
          <a href={taskHref(b.number)}>
            #{b.number} {b.title}
          </a>
        )}
        empty={
          detail.items === undefined
            ? "No chain data: no project is known."
            : "Nothing in this milestone is blocked."
        }
      />
    </section>
  );
}

function ScopePanel({ detail }: { detail: DashboardMilestone }) {
  const change = scopeChange(detail.items?.scopeChange);
  return (
    <section className="panel" aria-labelledby="ms-scope">
      <PanelHeader
        id="ms-scope"
        title="Scope change"
        description="How the milestone's size moved over the recorded window."
      />
      {change === undefined ? (
        <p className="grouped__empty">
          No comparison yet: the recorded history does not cover the window.
        </p>
      ) : (
        <p>
          <Badge tone={change.growing ? "warn" : "neutral"}>{change.label}</Badge> {change.detail}
        </p>
      )}
    </section>
  );
}

function MilestoneInsights({ number, title }: { number: number; title: string }) {
  const insights = useInsights();
  return (
    <section className="panel" aria-labelledby="ms-insights">
      <PanelHeader
        id="ms-insights"
        title="Insights about this milestone"
        description="Forecasts first, then what is already wrong."
      />
      <RegionState
        resource={insights}
        label="insights"
        empty={(doc) =>
          aboutMilestone(doc.items, { number, title }).length === 0 ? (
            <p className="region__title">Nothing is raised about this milestone.</p>
          ) : undefined
        }
      >
        {(doc) => (
          <InsightGroups
            insights={aboutMilestone(doc.items, { number, title })}
            onChanged={insights.reload}
          />
        )}
      </RegionState>
    </section>
  );
}

/** Will this milestone land on its due date, what gates the release, and what is holding it up. */
export function MilestoneDetailPage({ number }: { number: number }) {
  const resource = useMilestone(number);
  return (
    <RegionState resource={resource} label={`milestone #${number}`} skeletonLines={6}>
      {(detail) => (
        <div className="page__grid">
          <div className="page__wide">
            <ForecastPanel detail={detail} />
          </div>
          <div className="page__wide">
            <GatesPanel number={number} />
          </div>
          <div className="page__wide">
            <ItemsPanel detail={detail} />
          </div>
          <ChainsPanel detail={detail} />
          <ScopePanel detail={detail} />
          <div className="page__wide">
            <MilestoneInsights number={number} title={detail.metrics.title} />
          </div>
        </div>
      )}
    </RegionState>
  );
}
