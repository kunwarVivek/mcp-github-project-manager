import {
  useBurndownChart,
  useCycleTimeChart,
  useLiveRefreshToken,
  useVelocityChart,
} from "../app/data";
import {
  BarSeriesChart,
  BurndownChart,
  Caveats,
  DistributionChart,
  PanelHeader,
  RegionState,
} from "../molecules";

/** Committed against completed work of the last sprints: is the team getting faster or slower. */
export function VelocityPanel({
  id,
  description = "Work committed to each recent sprint against what was completed.",
}: {
  id: string;
  description?: string;
}) {
  const resource = useVelocityChart(undefined, useLiveRefreshToken());
  return (
    <section aria-labelledby={id} className="panel">
      <PanelHeader id={id} title="Velocity" description={description} />
      <RegionState resource={resource} label="velocity" skeletonLines={4}>
        {(brief) => (
          <>
            <Caveats items={brief.caveats} />
            <BarSeriesChart chart={brief} label="Velocity per sprint" />
          </>
        )}
      </RegionState>
    </section>
  );
}

/** Remaining work per day of the running sprint against the ideal line; used inside the sprint panel. */
export function BurndownBlock() {
  const resource = useBurndownChart(useLiveRefreshToken());
  return (
    <RegionState
      resource={resource}
      label="burndown"
      skeletonLines={4}
      empty={(brief) =>
        brief.burndown === undefined ? (
          <p className="region__text">No sprint is running, so there is no burndown to draw.</p>
        ) : undefined
      }
    >
      {(brief) =>
        brief.burndown === undefined ? null : (
          <BurndownChart
            chart={brief.burndown}
            label={`Burndown of ${brief.burndown.sprint.title}`}
          />
        )
      }
    </RegionState>
  );
}

/** How long closed work took: the team's distribution, or one agent's when `agentId` is given. */
export function CycleTimePanel({
  id,
  agentId,
  title = "Cycle time",
  description = "Claimed to closed, with the median and 85th percentile marked.",
}: {
  id: string;
  agentId?: string;
  title?: string;
  description?: string;
}) {
  const resource = useCycleTimeChart(agentId, useLiveRefreshToken());
  return (
    <section aria-labelledby={id} className="panel">
      <PanelHeader id={id} title={title} description={description} />
      <RegionState resource={resource} label={title.toLowerCase()} skeletonLines={4}>
        {(brief) => (
          <>
            <Caveats items={brief.caveats} />
            <DistributionChart
              chart={brief}
              label={agentId === undefined ? "Team cycle time" : `Cycle time of ${agentId}`}
            />
          </>
        )}
      </RegionState>
    </section>
  );
}
