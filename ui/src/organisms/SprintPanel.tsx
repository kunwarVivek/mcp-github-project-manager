import { useSprintHealth } from "../app/data";
import { Figure, Meter } from "../atoms";
import { toolCallModel } from "../lib/digest";
import { formatCount, formatDate, pluralize } from "../lib/format";
import type { UiRole } from "../lib/roles";
import { Caveats, PanelHeader, RegionState, ToolCallBlock, VerdictBadge } from "../molecules";

export function SprintPanel({ role }: { role: UiRole }) {
  const resource = useSprintHealth(role);
  return (
    <section aria-labelledby="sprint-title" className="panel">
      <PanelHeader
        id="sprint-title"
        title="Sprint health"
        description="Progress against the ideal burndown for the sprint running now."
      />
      <RegionState
        resource={resource}
        label="sprint health"
        empty={(model) =>
          model === null ? (
            <>
              <p className="region__title">No sprint is running</p>
              <p className="region__text">
                Create or start a sprint and its burndown appears here.
              </p>
            </>
          ) : undefined
        }
      >
        {(model) => {
          if (model === null) return null;
          const { health } = model;
          const done = health.scope === 0 ? 0 : (health.completed / health.scope) * 100;
          const ideal =
            health.scope === 0
              ? 0
              : ((health.scope - health.burndown.idealRemaining) / health.scope) * 100;
          return (
            <>
              <p className="sprint__title">
                <strong>{health.sprint.title}</strong> <VerdictBadge verdict={health.verdict} />
              </p>
              <p className="sprint__dates">
                {formatDate(health.sprint.startsAt)} to {formatDate(health.sprint.endsAt)},{" "}
                {pluralize(health.daysLeft, "day")} left
              </p>
              <p>{health.rationale}</p>
              <div className="sprint__meters">
                <Meter
                  percent={done}
                  label={`Completed, ${Math.round(done)} percent of scope`}
                  caption={`Done ${Math.round(done)}%`}
                  tone="good"
                />
                <Meter
                  percent={ideal}
                  label={`Ideal progress today, ${Math.round(ideal)} percent of scope`}
                  caption={`Ideal today ${Math.round(ideal)}%`}
                  tone="neutral"
                />
              </div>
              <Caveats items={model.caveats} />
              <dl className="figures">
                <Figure value={formatCount(health.scope)} label={`Scope (${health.unit})`} />
                <Figure value={formatCount(health.completed)} label="Completed" />
                <Figure value={formatCount(health.remaining)} label="Remaining" />
                <Figure value={formatCount(health.projectedSpill)} label="Projected to spill" />
                {health.scopeAdded !== undefined ? (
                  <Figure
                    value={`+${formatCount(health.scopeAdded)}`}
                    label="Created mid-sprint"
                  />
                ) : null}
              </dl>
              {health.verdict !== "on_track" &&
              health.verdict !== "done" &&
              health.nextActions.length > 0 ? (
                <details className="table__details">
                  <summary>Suggested calls ({health.nextActions.length})</summary>
                  {health.nextActions.map((next) => {
                    const call = toolCallModel(next);
                    return <ToolCallBlock key={call.text} call={call} />;
                  })}
                </details>
              ) : null}
            </>
          );
        }}
      </RegionState>
    </section>
  );
}
