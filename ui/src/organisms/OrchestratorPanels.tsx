import type { AssignmentPlanBrief, CriticalPathBrief } from "../../../src/domain/briefs";
import { useNow } from "../app/useNow";
import type { Resource } from "../app/useResource";
import { Badge, Figure } from "../atoms";
import { toolCallModel } from "../lib/digest";
import { pluralize } from "../lib/format";
import type { AttentionModel, FleetModel } from "../lib/models";
import {
  assignmentModel,
  criticalPathModel,
  DISPATCH_VERDICT,
  dispatchVerdict,
  forecastRows,
  type PlanRow,
  staleModel,
} from "../lib/orchestrator";
import {
  AgentLink,
  Caveats,
  GroupedList,
  HealthCounts,
  NextCalls,
  Notice,
  PanelHeader,
  RegionState,
  TaskLink,
  VerdictBanner,
} from "../molecules";

/** The forecasts that say a claim will fail: its holder goes quiet or runs out of budget. */
export const AT_RISK_TYPES = ["claim_at_risk", "agent_stale_soon"] as const;

/** What to do right now: one verdict from stale agents, claims forecast to fail and work waiting. */
export function DispatchPanel({
  fleet,
  attention,
  plan,
}: {
  fleet: Resource<FleetModel>;
  attention: Resource<AttentionModel>;
  plan: Resource<AssignmentPlanBrief>;
}) {
  const now = useNow();
  return (
    <section aria-labelledby="dispatch-title" className="panel">
      <PanelHeader
        id="dispatch-title"
        title="What needs dispatching?"
        description="Stale agents, claims forecast to fail, and ready work waiting for an agent."
      />
      <RegionState resource={fleet} label="dispatch status" skeletonLines={3}>
        {(model) => {
          const stale = staleModel(model.swarm);
          const atRisk = forecastRows(attention.data?.items ?? [], now, AT_RISK_TYPES);
          const hours = atRisk.map((r) => r.hoursLeft).filter((h): h is number => h !== undefined);
          const verdict = dispatchVerdict({
            claimsAtRisk: atRisk.length,
            soonestHoursLeft: hours.length === 0 ? undefined : Math.min(...hours),
            stale: stale?.count ?? 0,
            proposals: plan.data?.proposals.length ?? 0,
            unclaimedReady: model.swarm.unclaimedReady,
            unknownFleet: model.registryError !== undefined,
          });
          const view = DISPATCH_VERDICT[verdict.verdict];
          return (
            <>
              <VerdictBanner label={view.label} tone={view.tone} reason={verdict.headline}>
                {verdict.reasons.length > 0 ? (
                  <ul className="evidence" aria-label="Why">
                    {verdict.reasons.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                ) : null}
              </VerdictBanner>
              <Caveats items={model.caveats} />
              <dl className="figures">
                <Figure value={model.swarm.unclaimedReady} label="Ready, unclaimed" />
                <Figure value={atRisk.length} label="Claims at risk" />
                <Figure value={stale?.count ?? 0} label="Stale agents" />
                <Figure value={model.swarm.reviewQueue.depth} label="In review" />
              </dl>
              <HealthCounts counts={model.swarm.fleet} />
            </>
          );
        }}
      </RegionState>
    </section>
  );
}

/** Stale agents and the bulk calls that reclaim their claims, preview first. */
export function ReclaimPanel({ fleet }: { fleet: Resource<FleetModel> }) {
  return (
    <section aria-labelledby="reclaim-title" className="panel">
      <PanelHeader
        id="reclaim-title"
        title="Stale agents"
        description="Silent past their limit. Their claims can be reclaimed so others take the work."
      />
      <RegionState
        resource={fleet}
        label="stale agents"
        skeletonLines={3}
        empty={(model) =>
          staleModel(model.swarm) === undefined && model.registryError === undefined ? (
            <>
              <p className="region__title">No agent is stale</p>
              <p className="region__text">Every agent holding a claim has reported in on time.</p>
            </>
          ) : undefined
        }
      >
        {(model) => {
          const stale = staleModel(model.swarm);
          return (
            <>
              {model.registryError ? (
                <Notice tone="caution">
                  The agent registry could not be read ({model.registryError}); staleness is
                  unknown.
                </Notice>
              ) : null}
              {stale !== undefined ? (
                <>
                  <p>{stale.summary}</p>
                  <ul className="agents">
                    {stale.agents.map((agent) => (
                      <li className="agents__item" key={agent.agentId}>
                        <AgentLink id={agent.agentId} /> <Badge tone="warn">Stale</Badge>
                        <span className="table__sub">
                          {agent.detail}
                          {agent.since !== undefined ? `, for ${agent.since}` : ""}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <NextCalls calls={stale.calls} label="Reclaim calls" />
                </>
              ) : null}
            </>
          );
        }}
      </RegionState>
    </section>
  );
}

/** Proposed assignments, best match first, and the moves that would relieve an overloaded or failing agent. */
export function AssignmentPlanPanel({ resource }: { resource: Resource<AssignmentPlanBrief> }) {
  return (
    <section aria-labelledby="assignment-title" className="panel">
      <PanelHeader
        id="assignment-title"
        title="Assignment plan"
        description="Who should take which ready item, and what to move off agents that cannot finish."
      />
      <RegionState
        resource={resource}
        label="assignment plan"
        skeletonLines={4}
        empty={(brief) =>
          brief.proposals.length === 0 && brief.rebalance.length === 0 ? (
            <>
              <p className="region__title">No assignment to propose</p>
              <p className="region__text">
                Either no ready work is waiting or no idle agent can take it.
              </p>
            </>
          ) : undefined
        }
      >
        {(brief) => {
          const model = assignmentModel(brief);
          return (
            <>
              <Caveats items={brief.caveats} />
              <GroupedList<PlanRow>
                groups={[
                  {
                    key: "proposals",
                    title: "Assign",
                    note: "Best match first. Send the calls below to put them in motion.",
                    items: model.proposals,
                  },
                  {
                    key: "rebalance",
                    title: "Move",
                    note:
                      model.unplaced > 0
                        ? `${model.unplaced} of these have no agent that can take them yet.`
                        : "Work to take off agents that cannot finish it.",
                    items: model.rebalance,
                  },
                ]}
                itemKey={(row) =>
                  `${row.kind}:${row.issue.number}:${row.kind === "assign" ? row.agentId : row.fromAgentId}`
                }
                limit={5}
                renderItem={(row) =>
                  row.kind === "assign" ? (
                    <>
                      <TaskLink number={row.issue.number} title={row.issue.title} /> to{" "}
                      <AgentLink id={row.agentId} />
                      <span className="item-meta">
                        {" "}
                        match {row.score}. {row.reason}
                      </span>
                    </>
                  ) : (
                    <>
                      <TaskLink number={row.issue.number} title={row.issue.title} /> from{" "}
                      <AgentLink id={row.fromAgentId} />{" "}
                      {row.toAgentId !== undefined ? (
                        <>
                          to <AgentLink id={row.toAgentId} />
                        </>
                      ) : (
                        <Badge tone="warn">No agent can take it</Badge>
                      )}
                      <span className="item-meta"> {row.reason}</span>
                    </>
                  )
                }
              />
              <NextCalls calls={model.calls} label="Calls to send" />
            </>
          );
        }}
      </RegionState>
    </section>
  );
}

/** The chain of work that sets the finish date, in order, and how much slack the date has. */
export function CriticalPathPanel({ resource }: { resource: Resource<CriticalPathBrief> }) {
  return (
    <section aria-labelledby="critical-path-title" className="panel">
      <PanelHeader
        id="critical-path-title"
        title="Critical path"
        description="The longest chain of blocked work. Unblocking anything off it does not move the date."
      />
      <RegionState
        resource={resource}
        label="critical path"
        skeletonLines={3}
        empty={(brief) =>
          brief.path.length === 0 ? (
            <>
              <p className="region__title">No dependency chain</p>
              <p className="region__text">
                No open item is blocked by another, so nothing sets the pace.
              </p>
            </>
          ) : undefined
        }
      >
        {(brief) => {
          const model = criticalPathModel(brief);
          return (
            <>
              <Caveats items={brief.caveats} />
              <p className="detail__sub">
                {model.steps.length} steps, {model.total} end to end.{" "}
                {model.slack !== undefined ? (
                  <Badge tone={model.slack.tone}>{model.slack.text}</Badge>
                ) : null}
              </p>
              {model.cycles > 0 ? (
                <Notice tone="caution">
                  {model.cycles} dependency {model.cycles === 1 ? "cycle blocks" : "cycles block"}{" "}
                  work from ever starting.
                </Notice>
              ) : null}
              {model.unestimated > 0 ? (
                <Notice>
                  {pluralize(model.unestimated, "item")} on the graph{" "}
                  {model.unestimated === 1 ? "has" : "have"} no estimate and count as 1.
                </Notice>
              ) : null}
              <ol className="path">
                {model.steps.map((step) => (
                  <li key={step.number}>
                    <TaskLink number={step.number} title={step.title} />
                  </li>
                ))}
              </ol>
              <NextCalls calls={brief.nextActions.map(toolCallModel)} />
            </>
          );
        }}
      </RegionState>
    </section>
  );
}
