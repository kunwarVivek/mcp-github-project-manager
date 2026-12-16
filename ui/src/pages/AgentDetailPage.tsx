import type { DashboardAgentDetail } from "../../../src/domain/dashboard/api";
import { useAgentActivity, useAgentDetail, useBrief, useInsights } from "../app/data";
import { useNow } from "../app/useNow";
import { Badge, Meter } from "../atoms";
import {
  agentActivity,
  agentBudget,
  agentVerdict,
  reviewWait,
  scorecardFacts,
} from "../lib/agentDetail";
import { formatRelative, humanize } from "../lib/format";
import { aboutAgent } from "../lib/related";
import { agentHref, taskHref } from "../lib/routes";
import {
  Caveats,
  KeyValueList,
  PanelHeader,
  RegionState,
  Timeline,
  VerdictBanner,
} from "../molecules";
import { CycleTimePanel, InsightGroups } from "../organisms";

function VerdictPanel({ detail }: { detail: DashboardAgentDetail }) {
  const now = useNow();
  const verdict = agentVerdict(detail);
  const { agent, heartbeat } = detail;
  return (
    <section className="panel" aria-labelledby="agent-verdict">
      <PanelHeader
        id="agent-verdict"
        title={agent.name}
        description={`${humanize(agent.role)} on ${agent.runtime}`}
      />
      <VerdictBanner label={verdict.label} tone={verdict.tone} reason={verdict.reason}>
        <KeyValueList
          items={[
            {
              label: "Last heard from",
              value:
                heartbeat.lastHeartbeat === undefined
                  ? "Never"
                  : formatRelative(heartbeat.lastHeartbeat, now),
              hint: `Stale after ${heartbeat.staleAfterMinutes} min of silence`,
            },
            { label: "Registry status", value: <Badge>{humanize(agent.status)}</Badge> },
            {
              label: "Capabilities",
              value: agent.capabilities.length === 0 ? undefined : agent.capabilities.join(", "),
            },
            {
              label: "Parent agent",
              value:
                agent.parentAgentId === undefined ? undefined : (
                  <a href={agentHref(agent.parentAgentId)}>{agent.parentAgentId}</a>
                ),
            },
          ]}
        />
      </VerdictBanner>
      <Caveats items={detail.caveats} />
    </section>
  );
}

function ClaimPanel({ detail }: { detail: DashboardAgentDetail }) {
  const { task, review, reworkFeedback } = detail;
  const wait = reviewWait(review);
  return (
    <section className="panel" aria-labelledby="agent-claim">
      <PanelHeader
        id="agent-claim"
        title="Current claim"
        description="The task this agent holds and where it waits."
      />
      {task === null ? (
        <p className="grouped__empty">Holds no task.</p>
      ) : (
        <div className="detail__stack">
          <KeyValueList
            items={[
              {
                label: "Task",
                value: (
                  <a href={taskHref(task.issueNumber)}>
                    #{task.issueNumber} {task.title}
                  </a>
                ),
              },
              { label: "Branch", value: task.branch },
              {
                label: "Progress",
                value: task.progress === undefined ? undefined : `${Math.round(task.progress)}%`,
              },
              {
                label: "Issue state",
                value: task.issueState === undefined ? undefined : humanize(task.issueState),
              },
            ]}
          />
          {wait !== undefined ? (
            <div>
              <p>
                <Badge tone={wait.tone}>{wait.overSla ? "Over SLA" : "In review"}</Badge>{" "}
                <span>{wait.label}</span>
              </p>
              <Meter percent={wait.percent} tone={wait.tone} label="Review wait against the SLA" />
            </div>
          ) : (
            <p className="detail__sub">Not waiting for review.</p>
          )}
          {reworkFeedback !== undefined ? (
            <p>
              <Badge tone="bad">Sent back</Badge> {reworkFeedback.body}
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}

function BudgetPanel({ detail }: { detail: DashboardAgentDetail }) {
  const now = useNow();
  const fleet = useBrief("fleet_budget");
  const owner = fleet.data?.fleet.owners.find((o) => o.agentId === detail.agent.id);
  const budget = agentBudget(detail.budget, owner, now);
  return (
    <section className="panel" aria-labelledby="agent-budget">
      <PanelHeader
        id="agent-budget"
        title="Token budget"
        description="Burn so far and when it runs out."
      />
      {budget === undefined ? (
        <p className="grouped__empty">
          No budget of its own.{" "}
          {detail.agent.parentAgentId === undefined
            ? "Set one so spend is capped."
            : "Its spend counts against its parent's budget."}
        </p>
      ) : (
        <div className="detail__stack">
          <Meter
            percent={budget.percent}
            tone={budget.tone}
            label="Budget used"
            caption={`${Math.round(budget.percent)}%`}
          />
          <KeyValueList
            items={[
              { label: "Used", value: budget.usage, hint: budget.provenance },
              { label: "Remaining", value: budget.remaining },
              {
                label: "Projection",
                value: <Badge tone={budget.projectionTone}>{budget.projection}</Badge>,
              },
            ]}
          />
        </div>
      )}
    </section>
  );
}

function ScorecardPanel({ detail }: { detail: DashboardAgentDetail }) {
  const facts = scorecardFacts(detail.scorecard);
  return (
    <section className="panel" aria-labelledby="agent-score">
      <PanelHeader
        id="agent-score"
        title="Scorecard"
        description="Delivery over the scorecard window."
      />
      {facts.length === 0 ? (
        <p className="grouped__empty">
          No scorecard: the agent has no activity in the window, or no project is known.
        </p>
      ) : (
        <KeyValueList
          items={facts.map((f) => ({ label: f.label, value: f.value, hint: f.hint }))}
        />
      )}
    </section>
  );
}

function ActivityPanel({ detail }: { detail: DashboardAgentDetail }) {
  const now = useNow();
  const feed = useAgentActivity(detail.agent.id);
  const entries = agentActivity(detail, feed.data ?? []);
  return (
    <section className="panel" aria-labelledby="agent-activity">
      <PanelHeader
        id="agent-activity"
        title="Recent activity"
        description="Heartbeats, tool calls and rework, newest first."
      />
      <Timeline
        now={now}
        entries={entries.map((e) => ({
          id: e.id,
          at: e.at,
          title: e.title,
          detail: e.detail,
          tone: e.tone,
        }))}
        empty={feed.loading ? "Loading activity…" : "No activity recorded for this agent yet."}
      />
      {feed.error !== undefined ? (
        <p className="detail__sub">The activity feed could not be loaded: {feed.error.message}</p>
      ) : null}
    </section>
  );
}

function AgentInsights({ id }: { id: string }) {
  const insights = useInsights();
  return (
    <section className="panel" aria-labelledby="agent-insights">
      <PanelHeader
        id="agent-insights"
        title="Insights about this agent"
        description="Forecasts first, then what is already wrong."
      />
      <RegionState
        resource={insights}
        label="insights"
        empty={(doc) =>
          aboutAgent(doc.items, id).length === 0 ? (
            <p className="region__title">Nothing is raised about this agent.</p>
          ) : undefined
        }
      >
        {(doc) => (
          <InsightGroups insights={aboutAgent(doc.items, id)} onChanged={insights.reload} />
        )}
      </RegionState>
    </section>
  );
}

/** Is this agent healthy, what does it hold, and what is about to go wrong for it. */
export function AgentDetailPage({ id }: { id: string }) {
  const resource = useAgentDetail(id);
  return (
    <RegionState resource={resource} label={`agent ${id}`} skeletonLines={6}>
      {(detail) => (
        <div className="page__grid">
          <div className="page__wide">
            <VerdictPanel detail={detail} />
          </div>
          <ClaimPanel detail={detail} />
          <BudgetPanel detail={detail} />
          <div className="page__wide">
            <AgentInsights id={detail.agent.id} />
          </div>
          <ScorecardPanel detail={detail} />
          <CycleTimePanel
            id="agent-cycle-title"
            agentId={detail.agent.id}
            title="Cycle time"
            description="How long this agent's closed work took, claimed to closed."
          />
          <ActivityPanel detail={detail} />
        </div>
      )}
    </RegionState>
  );
}
