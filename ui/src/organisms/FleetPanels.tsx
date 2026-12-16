import { useAgents, useLiveRefreshToken } from "../app/data";
import { useNow } from "../app/useNow";
import type { Resource } from "../app/useResource";
import { Badge, Meter } from "../atoms";
import { budgetRows } from "../lib/briefs";
import { formatRelative } from "../lib/format";
import { HEALTH_VIEW, healthDetail, sortByHealth } from "../lib/health";
import type { FleetModel, RosterEntry } from "../lib/models";
import { AgentLink, HealthCounts, Notice, PanelHeader, RegionState, TaskLink } from "../molecules";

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
                    <th scope="row">
                      <AgentLink id={row.agentId} />
                    </th>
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
                        <span className="table__title">
                          <AgentLink id={entry.agent.id} name={entry.agent.name} />
                        </span>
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
                              {entry.currentTask.issueNumber !== undefined ? (
                                <TaskLink
                                  number={entry.currentTask.issueNumber}
                                  title={entry.currentTask.title}
                                />
                              ) : (
                                entry.currentTask.title
                              )}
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
