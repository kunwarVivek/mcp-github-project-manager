import type {
  AgentScorecardsBrief,
  BottlenecksBrief,
  CapacityBrief,
  InflightEtasBrief,
  PolicyVsActualBrief,
} from "../../../src/domain/briefs";
import { useNow } from "../app/useNow";
import type { Resource } from "../app/useResource";
import { Badge, Figure, Meter } from "../atoms";
import { toolCallModel } from "../lib/digest";
import {
  bottleneckModel,
  capacityModel,
  etaModel,
  policyActualModel,
  scorecardRows,
  TEAM_VERDICT,
  teamHealth,
} from "../lib/em";
import type { AttentionModel, FleetModel } from "../lib/models";
import { forecastRows } from "../lib/orchestrator";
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

/**
 * The EM's first answer: is the team healthy. One verdict built from the fleet's states, the
 * capacity gap, the forecasts and the slowest stage, with the reasons that set it.
 */
export function TeamHealthPanel({
  fleet,
  capacity,
  bottlenecks,
  attention,
}: {
  fleet: Resource<FleetModel>;
  capacity: Resource<CapacityBrief>;
  bottlenecks: Resource<BottlenecksBrief>;
  attention: Resource<AttentionModel>;
}) {
  const now = useNow();
  return (
    <section aria-labelledby="team-health-title" className="panel">
      <PanelHeader
        id="team-health-title"
        title="Is the team healthy?"
        description="One verdict from agent health, capacity, forecasts and flow."
      />
      <RegionState resource={fleet} label="team health" skeletonLines={3}>
        {(model) => {
          const health = teamHealth({
            fleet: model.registryError ? undefined : model.swarm.fleet,
            capacityGaps:
              capacity.data === undefined ? 0 : capacityModel(capacity.data).gaps.length,
            preventive:
              attention.data === undefined ? 0 : forecastRows(attention.data.items, now).length,
            worstStage: bottlenecks.data?.worstStage,
            reworkRate: bottlenecks.data?.reworkRate,
          });
          const view = TEAM_VERDICT[health.verdict];
          return (
            <>
              <VerdictBanner label={view.label} tone={view.tone} reason={health.headline}>
                {health.reasons.length > 0 ? (
                  <ul className="evidence" aria-label="Why">
                    {health.reasons.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                ) : null}
              </VerdictBanner>
              <Caveats items={model.caveats} />
              <dl className="figures">
                <Figure value={model.swarm.agentsTotal} label="Agents" />
                <Figure value={model.swarm.healthy} label="Healthy" />
                <Figure value={model.swarm.unclaimedReady} label="Ready, unclaimed" />
                <Figure value={model.swarm.reviewQueue.depth} label="In review" />
                <Figure
                  value={`${model.budget.usagePercent}%`}
                  label="Token budget used"
                  note={`${model.budget.warning} warning, ${model.budget.exhausted} exhausted`}
                />
              </dl>
              <HealthCounts counts={model.swarm.fleet} />
            </>
          );
        }}
      </RegionState>
    </section>
  );
}

/** Ready work against idle agents, by priority and by role, and the gaps between them. */
export function CapacityPanel({ resource }: { resource: Resource<CapacityBrief> }) {
  return (
    <section aria-labelledby="capacity-title" className="panel">
      <PanelHeader
        id="capacity-title"
        title="Capacity"
        description="Ready work against agents free to take it."
      />
      <RegionState resource={resource} label="capacity" skeletonLines={4}>
        {(brief) => {
          const model = capacityModel(brief);
          return (
            <>
              <p className={`capacity__summary capacity__summary--${model.tone}`}>
                <Badge tone={model.tone}>{model.label}</Badge> {model.summary}
              </p>
              <Caveats items={brief.caveats} />
              <div className="capacity__cols">
                <div>
                  <h3 className="blockers__title">Demand: ready work</h3>
                  <ul className="capacity__list">
                    {model.demand.map((d) => (
                      <li key={d.priority}>
                        <strong className="num">{d.readyCount}</strong> {d.priority}
                        {d.points !== undefined ? (
                          <span className="item-meta"> {d.points} points</span>
                        ) : null}
                        {d.labels.length > 0 ? (
                          <span className="item-meta"> {d.labels.join(", ")}</span>
                        ) : null}
                      </li>
                    ))}
                    {model.demand.length === 0 ? (
                      <li className="item-meta">No ready work.</li>
                    ) : null}
                  </ul>
                </div>
                <div>
                  <h3 className="blockers__title">Supply: idle agents</h3>
                  <ul className="capacity__list">
                    {model.supply.map((s) => (
                      <li key={s.role}>
                        <strong className="num">{s.idleAgents}</strong> {s.role}
                        {s.capabilities.length > 0 ? (
                          <span className="item-meta"> {s.capabilities.join(", ")}</span>
                        ) : null}
                      </li>
                    ))}
                    {model.supply.length === 0 ? (
                      <li className="item-meta">No idle agents.</li>
                    ) : null}
                  </ul>
                </div>
              </div>
              {model.gaps.length > 0 ? (
                <ul className="evidence" aria-label="Gaps">
                  {model.gaps.map((gap) => (
                    <li key={gap}>{gap}</li>
                  ))}
                </ul>
              ) : null}
              {model.unassignable.length > 0 ? (
                <GroupedList
                  groups={[
                    {
                      key: "unassignable",
                      title: "No agent can take these",
                      note: "Ready, but no registered agent has the capability.",
                      items: model.unassignable,
                    },
                  ]}
                  itemKey={(ref) => String(ref.number)}
                  limit={3}
                  renderItem={(ref) => <TaskLink number={ref.number} title={ref.title} />}
                />
              ) : null}
              <NextCalls calls={brief.nextActions.map(toolCallModel)} />
            </>
          );
        }}
      </RegionState>
    </section>
  );
}

/** Agents worth a look first, with delivery numbers; "flagged" is spelled in words. */
export function ScorecardsPanel({ resource }: { resource: Resource<AgentScorecardsBrief> }) {
  return (
    <section aria-labelledby="scorecards-title" className="panel">
      <PanelHeader
        id="scorecards-title"
        title="Agent scorecards"
        description="Output, quality and cost per agent. Flagged agents first."
      />
      <RegionState
        resource={resource}
        label="agent scorecards"
        skeletonLines={4}
        empty={(brief) =>
          brief.agents.length === 0 ? (
            <>
              <p className="region__title">No agent activity in this window</p>
              <p className="region__text">Scorecards fill in once agents close work.</p>
            </>
          ) : undefined
        }
      >
        {(brief) => (
          <>
            <Caveats items={brief.caveats} />
            <p className="detail__sub">Last {brief.window.days} days.</p>
            <div className="table-wrap">
              <table className="table table--stack">
                <caption className="sr-only">
                  Agents with delivery and quality figures, flagged first
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Agent</th>
                    <th scope="col">Closed / merged</th>
                    <th scope="col">First pass</th>
                    <th scope="col">Rework</th>
                    <th scope="col">Cycle (median)</th>
                    <th scope="col">Cost per PR</th>
                  </tr>
                </thead>
                <tbody>
                  {scorecardRows(brief.agents).map((row) => (
                    <tr key={row.agentId}>
                      <th scope="row">
                        <span className="table__title">
                          <AgentLink id={row.agentId} name={row.name} />
                        </span>
                        <span className="table__sub">
                          <Badge tone={row.health.tone}>{row.health.label}</Badge>
                          {row.flags
                            .filter((flag) => flag !== row.health.label)
                            .map((flag) => (
                              <Badge key={flag} tone="warn">
                                {flag}
                              </Badge>
                            ))}
                        </span>
                      </th>
                      <td className="num" data-label="Closed / merged">
                        {row.closed} / {row.mergedPrs}
                      </td>
                      <td className="num" data-label="First pass">
                        {row.firstPass ?? "No data"}
                      </td>
                      <td className="num" data-label="Rework">
                        {row.reworkCount}
                      </td>
                      <td className="num" data-label="Cycle (median)">
                        {row.cycle ?? "No data"}
                      </td>
                      <td className="num" data-label="Cost per PR">
                        {row.costPerPr ?? "No merged PR"}
                        <span className="table__sub">{row.tokens} tokens used</span>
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

/** Where work waits: time in each stage, the slowest first, and how often work goes back a stage. */
export function BottlenecksPanel({ resource }: { resource: Resource<BottlenecksBrief> }) {
  return (
    <section aria-labelledby="bottlenecks-title" className="panel">
      <PanelHeader
        id="bottlenecks-title"
        title="Bottlenecks"
        description="Time in each stage. The median is typical; the 85th percentile is the slow tail."
      />
      <RegionState
        resource={resource}
        label="bottlenecks"
        skeletonLines={4}
        empty={(brief) =>
          brief.stages.length === 0 ? (
            <>
              <p className="region__title">No stage history yet</p>
              <p className="region__text">
                Stage times are recorded as work changes status, so this fills in over time.
              </p>
            </>
          ) : undefined
        }
      >
        {(brief) => {
          const model = bottleneckModel(brief);
          return (
            <>
              <Caveats items={brief.caveats} />
              {model.rework !== undefined ? (
                <Notice tone={model.rework.tone === "warn" ? "caution" : "info"}>
                  {model.rework.percent}% of items went back to an earlier stage.
                </Notice>
              ) : null}
              <ul className="stages">
                {model.stages.map((stage) => (
                  <li className="stages__row" key={stage.status}>
                    <span className="stages__label">
                      {stage.label}
                      {stage.worst ? <Badge tone="warn">Slowest</Badge> : null}
                    </span>
                    <Meter
                      percent={stage.percent}
                      label={`${stage.label}: 85th percentile ${stage.p85}`}
                      tone={stage.worst ? "warn" : "neutral"}
                    />
                    <span className="stages__n num">
                      {stage.p50} typical, {stage.p85} slow tail, {stage.count} items
                    </span>
                  </li>
                ))}
              </ul>
            </>
          );
        }}
      </RegionState>
    </section>
  );
}

/** When in-flight work is expected to land, from the cycle time of recently closed work and the time already spent. */
export function EtaPanel({ resource }: { resource: Resource<InflightEtasBrief> }) {
  const now = useNow();
  return (
    <section aria-labelledby="eta-title" className="panel">
      <PanelHeader
        id="eta-title"
        title="Expected finish"
        description="Per in-flight item and per agent, from how long recent work took."
      />
      <RegionState resource={resource} label="expected finish" skeletonLines={4}>
        {(brief) => {
          const model = etaModel(brief, now);
          return (
            <>
              <VerdictBanner
                label={model.verdict.label}
                tone={model.verdict.tone}
                reason={model.verdict.reason}
              >
                {model.basis !== undefined ? <span>{model.basis}</span> : null}
              </VerdictBanner>
              <Caveats items={brief.caveats} />
              <GroupedList
                groups={model.groups.map((group) => ({
                  key: group.pace,
                  title: group.title,
                  note: group.note,
                  items: group.items,
                }))}
                itemKey={(item) => String(item.number)}
                limit={4}
                empty="No agent holds work right now."
                renderItem={(item) => (
                  <>
                    <TaskLink number={item.number} title={item.title} />
                    <span className="item-meta">
                      {" "}
                      {item.owner !== undefined ? `${item.owner}, ` : ""}
                      {item.spent} so far
                      {item.expected !== undefined ? `, expected ${item.expected}` : ""}
                      {item.slowTail !== undefined ? `, slow tail ${item.slowTail}` : ""}
                    </span>
                  </>
                )}
              />
              {model.more > 0 ? (
                <p className="detail__sub">
                  {model.more} more in flight are not listed; the longest-running are shown.
                </p>
              ) : null}
              {model.agents.length > 0 ? (
                <div className="table-wrap">
                  <table className="table table--stack">
                    <caption className="sr-only">
                      In-flight work and expected finish per agent
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Agent</th>
                        <th scope="col">In flight</th>
                        <th scope="col">Past typical</th>
                        <th scope="col">Expected</th>
                      </tr>
                    </thead>
                    <tbody>
                      {model.agents.map((agent) => (
                        <tr key={agent.agentId}>
                          <th scope="row">
                            <AgentLink id={agent.agentId} />
                          </th>
                          <td className="num" data-label="In flight">
                            {agent.items}
                          </td>
                          <td data-label="Past typical">{agent.running}</td>
                          <td data-label="Expected">{agent.finish ?? "No date"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
              <NextCalls calls={brief.nextActions.map(toolCallModel)} />
            </>
          );
        }}
      </RegionState>
    </section>
  );
}

/** The team's own limits against what is measured now; a breached limit leads, a changed one is marked. */
export function PolicyActualPanel({ resource }: { resource: Resource<PolicyVsActualBrief> }) {
  return (
    <section aria-labelledby="policy-actual-title" className="panel">
      <PanelHeader
        id="policy-actual-title"
        title="Policy against reality"
        description="Each team limit next to the worst figure measured for it."
      />
      <RegionState resource={resource} label="policy against reality" skeletonLines={4}>
        {(brief) => {
          const model = policyActualModel(brief);
          return (
            <>
              <VerdictBanner
                label={model.verdict.label}
                tone={model.verdict.tone}
                reason={model.verdict.reason}
              />
              <Caveats items={brief.caveats} />
              <div className="table-wrap">
                <table className="table table--stack">
                  <caption className="sr-only">
                    Team limits against measured figures, breached first
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Limit</th>
                      <th scope="col">Allowed</th>
                      <th scope="col">Measured</th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {model.rows.map((row) => (
                      <tr key={row.key}>
                        <th scope="row">
                          <span className="table__title">{row.label}</span>
                          {row.overridden ? (
                            <span className="table__sub">
                              <Badge tone="neutral">Changed from the default</Badge>
                            </span>
                          ) : null}
                        </th>
                        <td className="num" data-label="Allowed">
                          {row.limit}
                        </td>
                        <td className="num" data-label="Measured">
                          {row.actual}
                        </td>
                        <td data-label="Status">
                          <Badge tone={row.tone}>{row.status}</Badge>
                          {row.breaches > 0 ? (
                            <span className="table__sub">
                              {row.breaches} over:{" "}
                              {row.offenders.map((offender, index) => (
                                <span key={offender.subject}>
                                  {index > 0 ? ", " : ""}
                                  {offender.number !== undefined ? (
                                    <TaskLink number={offender.number} />
                                  ) : (
                                    <AgentLink id={offender.subject} />
                                  )}{" "}
                                  ({offender.value})
                                </span>
                              ))}
                            </span>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <NextCalls calls={brief.nextActions.map(toolCallModel)} />
            </>
          );
        }}
      </RegionState>
    </section>
  );
}
