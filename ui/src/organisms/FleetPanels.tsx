import { useAgents, useLiveRefreshToken } from "../app/data";
import { useNow } from "../app/useNow";
import type { Resource } from "../app/useResource";
import { Badge, Figure, Meter } from "../atoms";
import { budgetRows, groupAttentionByAgent } from "../lib/briefs";
import { toolCallModel } from "../lib/digest";
import { formatMinutes, formatRelative } from "../lib/format";
import { HEALTH_VIEW, healthDetail, sortByHealth } from "../lib/health";
import type { FleetModel, RosterEntry } from "../lib/models";
import {
  Caveats,
  HealthCounts,
  Notice,
  PanelHeader,
  RegionState,
  ToolCallBlock,
} from "../molecules";

/** The registry could not be read: say so instead of showing an empty fleet as a healthy one. */
function RegistryNotice({ fleet }: { fleet: FleetModel }) {
  return (
    <>
      {fleet.registryError ? (
        <Notice tone="caution">
          The agent registry could not be read ({fleet.registryError}). The fleet below is unknown,
          not empty.
        </Notice>
      ) : null}
      <Caveats items={fleet.caveats} />
    </>
  );
}

export function FleetSummary({ resource }: { resource: Resource<FleetModel> }) {
  return (
    <section aria-labelledby="fleet-title" className="panel">
      <PanelHeader
        id="fleet-title"
        title="Fleet at a glance"
        description="Registered agents, their health and the work waiting for them."
      />
      <RegionState resource={resource} label="fleet summary" skeletonLines={2}>
        {(fleet) => (
          <>
            <RegistryNotice fleet={fleet} />
            <dl className="figures">
              <Figure value={fleet.swarm.agentsTotal} label="Agents" />
              <Figure value={fleet.swarm.healthy} label="Healthy" />
              <Figure
                value={fleet.swarm.attention.total ?? fleet.swarm.attention.items.length}
                label="Needing attention"
              />
              <Figure value={fleet.swarm.unclaimedReady} label="Ready work unclaimed" />
              <Figure value={fleet.swarm.reviewQueue.depth} label="In review queue" />
              <Figure
                value={`${fleet.budget.usagePercent}%`}
                label="Token budget used"
                note={`${fleet.budget.warning} warning, ${fleet.budget.exhausted} exhausted`}
              />
            </dl>
            <HealthCounts counts={fleet.swarm.fleet} />
          </>
        )}
      </RegionState>
    </section>
  );
}

export function AgentAttentionPanel({ resource }: { resource: Resource<FleetModel> }) {
  return (
    <section aria-labelledby="agent-attention-title" className="panel">
      <PanelHeader
        id="agent-attention-title"
        title="Agents needing a decision"
        description="Stale, blocked, out of budget, or idle while work waits."
      />
      <RegionState
        resource={resource}
        label="agents needing a decision"
        empty={(fleet) =>
          fleet.swarm.attention.items.length === 0 && !fleet.registryError ? (
            fleet.swarm.agentsTotal === 0 ? (
              <>
                <p className="region__title">No agents to judge</p>
                <p className="region__text">
                  Nobody is registered yet, so there is nobody to be stale, blocked or out of
                  budget.
                </p>
              </>
            ) : (
              <>
                <p className="region__title">Every agent is healthy</p>
                <p className="region__text">
                  No agent is stale, blocked, over budget or idle while ready work exists.
                </p>
              </>
            )
          ) : undefined
        }
      >
        {(fleet) => (
          <ul className="agents">
            {groupAttentionByAgent(fleet.swarm.attention.items).map((agent) => (
              <li key={agent.agentId} className="agents__item">
                <h3 className="agents__name">{agent.agentId}</h3>
                <ul className="agents__reasons">
                  {agent.reasons.map((reason) => (
                    <li key={`${reason.label}:${reason.detail}`}>
                      <Badge
                        tone={
                          reason.label.startsWith("Budget") || reason.label === "Blocked"
                            ? "bad"
                            : "warn"
                        }
                      >
                        {reason.label}
                      </Badge>{" "}
                      {reason.detail}
                      {reason.since ? <span className="table__sub">For {reason.since}</span> : null}
                    </li>
                  ))}
                </ul>
                <details className="table__details">
                  <summary>Next actions ({agent.actions.length})</summary>
                  {agent.actions.map((call) => (
                    <ToolCallBlock key={call.text} call={call} />
                  ))}
                </details>
              </li>
            ))}
          </ul>
        )}
      </RegionState>
    </section>
  );
}

export function BudgetPanel({ resource }: { resource: Resource<FleetModel> }) {
  const now = useNow();
  return (
    <section aria-labelledby="budget-title" className="panel">
      <PanelHeader
        id="budget-title"
        title="Token budgets"
        description="One budget per root agent; its sub-agents draw from it."
      />
      <RegionState
        resource={resource}
        label="token budgets"
        empty={(fleet) =>
          fleet.budget.owners.length === 0 ? (
            <p className="region__title">No agent has a token budget</p>
          ) : undefined
        }
      >
        {(fleet) => (
          <div className="table-wrap">
            <table className="table table--stack">
              <caption className="sr-only">Token budget per root agent, most used first</caption>
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col">Used</th>
                  <th scope="col">State</th>
                </tr>
              </thead>
              <tbody>
                {budgetRows(fleet.budget, now).map((row) => (
                  <tr key={row.agentId}>
                    <th scope="row">{row.agentId}</th>
                    <td data-label="Used">
                      <Meter
                        percent={row.meterPercent}
                        label={`${row.agentId} budget used, ${row.usageLabel}`}
                        tone={row.tone}
                      />
                      <span className="table__sub num">
                        {row.usageLabel}, {row.tokens}
                      </span>
                    </td>
                    <td data-label="State">
                      <Badge tone={row.tone}>
                        {row.state === "ok"
                          ? "Within budget"
                          : row.state === "warning"
                            ? "Warning"
                            : "Exhausted"}
                      </Badge>
                      {row.projection ? <span className="table__sub">{row.projection}</span> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </RegionState>
    </section>
  );
}

export function AgentRosterPanel({ fleet }: { fleet?: Resource<FleetModel> }) {
  const resource = useAgents(useLiveRefreshToken());
  const now = useNow();
  const counts = fleet?.data?.swarm.fleet;
  return (
    <section aria-labelledby="roster-title" className="panel">
      <PanelHeader
        id="roster-title"
        title="Agents and claims"
        description="Who is working on what, and when each last reported in."
      />
      <RegionState
        resource={resource}
        label="agent roster"
        empty={(agents) =>
          agents.items.length === 0 ? (
            <>
              <p className="region__title">No agents registered</p>
              <p className="region__text">
                Agents appear here after they register through agent_work.
              </p>
            </>
          ) : undefined
        }
      >
        {(agents) => (
          <>
            {counts ? <HealthCounts counts={counts} /> : null}
            {agents.pageInfo.hasMore ? (
              <Notice>
                Showing the first {agents.items.length} of {agents.total ?? "more"} agents, most
                urgent first.
              </Notice>
            ) : null}
            <div className="table-wrap">
              <table className="table table--stack">
                <caption className="sr-only">
                  Registered agents with their verdict, current claim and heartbeat, most urgent
                  first
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Agent</th>
                    <th scope="col">Status</th>
                    <th scope="col">Claim</th>
                    <th scope="col">Last heartbeat</th>
                    <th scope="col">Budget</th>
                  </tr>
                </thead>
                <tbody>
                  {sortByHealth(agents.items as RosterEntry[]).map((entry) => (
                    <tr key={entry.agent.id}>
                      <th scope="row">
                        <span className="table__title">{entry.agent.name}</span>
                        <span className="table__sub">
                          <code className="agent-id">{entry.agent.id}</code>
                        </span>
                        <span className="table__sub">
                          {entry.agent.role}, {entry.agent.runtime}
                        </span>
                      </th>
                      <td data-label="Status">
                        <Badge tone={HEALTH_VIEW[entry.health.state].tone}>
                          {HEALTH_VIEW[entry.health.state].label}
                        </Badge>
                        {healthDetail(entry.health) ? (
                          <span className="table__sub">{healthDetail(entry.health)}</span>
                        ) : null}
                      </td>
                      <td data-label="Claim">
                        {entry.currentTask ? (
                          <>
                            <span className="table__title">
                              {entry.currentTask.issueNumber !== undefined
                                ? `#${entry.currentTask.issueNumber} `
                                : ""}
                              {entry.currentTask.title}
                            </span>
                            <span className="table__sub">
                              Claimed {formatRelative(entry.currentTask.claimedAt, now)}
                            </span>
                          </>
                        ) : (
                          <span className="table__sub">No claim</span>
                        )}
                      </td>
                      <td data-label="Last heartbeat">
                        {entry.lastHeartbeat ? formatRelative(entry.lastHeartbeat, now) : "Never"}
                      </td>
                      <td className="num" data-label="Budget">
                        {entry.budgetStatus ? (
                          <>
                            {entry.budgetStatus.usagePercent}% used
                            {entry.budgetStatus.isExhausted ? (
                              <span className="table__sub">Exhausted</span>
                            ) : entry.budgetStatus.isWarning ? (
                              <span className="table__sub">Near its limit</span>
                            ) : null}
                          </>
                        ) : (
                          <span className="table__sub">None</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </RegionState>
    </section>
  );
}

export function ReviewQueuePanel({ resource }: { resource: Resource<FleetModel> }) {
  return (
    <section aria-labelledby="queue-title" className="panel">
      <PanelHeader
        id="queue-title"
        title="Review queue"
        description="Work that agents have submitted and nobody has reviewed yet."
      />
      <RegionState
        resource={resource}
        label="review queue"
        skeletonLines={2}
        empty={(fleet) =>
          fleet.swarm.reviewQueue.depth === 0 && !fleet.registryError ? (
            <>
              <p className="region__title">The review queue is empty</p>
              <p className="region__text">
                Nothing is waiting for review. Submitted work shows up here as it arrives.
              </p>
            </>
          ) : undefined
        }
      >
        {(fleet) => (
          <>
            <RegistryNotice fleet={fleet} />
            <dl className="figures">
              <Figure value={fleet.swarm.reviewQueue.depth} label="Waiting for review" />
              <Figure
                value={
                  fleet.swarm.reviewQueue.oldestMinutes === undefined
                    ? "None"
                    : formatMinutes(fleet.swarm.reviewQueue.oldestMinutes)
                }
                label="Oldest has waited"
              />
            </dl>
            <ul className="agents">
              {fleet.swarm.reviewQueue.items.map((task) => (
                <li key={task.taskId} className="agents__item">
                  <p>
                    <a href={task.url}>
                      #{task.number} {task.title}
                    </a>{" "}
                    <span className="table__sub">
                      waiting {formatMinutes(task.waitingMinutes)}
                      {task.submittedBy ? `, submitted by ${task.submittedBy}` : ""}
                    </span>
                  </p>
                  <details className="table__details">
                    <summary>Reviewer calls ({task.next.length})</summary>
                    {task.next.map((next) => {
                      const call = toolCallModel(next);
                      return <ToolCallBlock key={call.text} call={call} />;
                    })}
                  </details>
                </li>
              ))}
            </ul>
          </>
        )}
      </RegionState>
    </section>
  );
}
