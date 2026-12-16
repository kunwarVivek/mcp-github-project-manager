import {
  type BurndownChartBrief,
  burndownChart,
  type CycleTimeChartBrief,
  cycleTimeChart,
  type VelocityChartBrief,
  velocityChart,
} from "../../domain/briefs";
import { ValidationError } from "../../domain/errors";
import { countOf } from "../../domain/text";
import { snapshotCaveats } from "./helpers";
import { envelope, requireIteration } from "./shared";
import type { BriefDeps } from "./types";

const DEFAULT_LAST_N = 6;
const DEFAULT_CYCLE_DAYS = 30;

/** Committed against completed work of the last sprints, from the items now assigned to each. */
export async function velocityChartBrief(
  deps: BriefDeps,
  projectId: string,
  opts: { lastN?: number } = {}
): Promise<VelocityChartBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const caveats = snapshotCaveats(snapshot);
  const chart = velocityChart(
    snapshot.items,
    snapshot.iterations,
    opts.lastN ?? DEFAULT_LAST_N,
    now
  );
  if (chart.sprints.length === 0) {
    caveats.push("No sprint has started, so there is no velocity yet.");
  } else {
    caveats.push(
      "Committed is the work assigned to each sprint now: work moved out of a sprint before it ended is not counted."
    );
  }
  return { ...envelope(snapshot, now, caveats, []), ...chart };
}

/** Remaining work per day of the sprint (`sprintId`, else the one running) with scope changes. */
export async function burndownChartBrief(
  deps: BriefDeps,
  projectId: string,
  sprintId?: string
): Promise<BurndownChartBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const caveats = snapshotCaveats(snapshot);
  let iteration: ReturnType<typeof requireIteration>;
  try {
    iteration = requireIteration(snapshot, now, sprintId);
  } catch (error) {
    if (sprintId === undefined && error instanceof ValidationError) {
      caveats.push("No sprint is running now.");
      return envelope(snapshot, now, caveats, []);
    }
    throw error;
  }
  const burndown = burndownChart(snapshot.items, iteration, now);
  caveats.push(
    "Scope is rebuilt from creation dates: work created after the sprint started counts as added that day; work moved in from elsewhere and scope removed are not observable."
  );
  if (snapshot.meta.truncation.items) {
    caveats.push("Sprint scope is measured on a capped item list; the sprint may be larger.");
  }
  return { ...envelope(snapshot, now, caveats, []), burndown };
}

/** Claimed-to-closed durations of work closed in the last `days`, for the team or one agent. */
export async function cycleTimeChartBrief(
  deps: BriefDeps,
  projectId: string,
  opts: { days?: number; agentId?: string } = {}
): Promise<CycleTimeChartBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const caveats = snapshotCaveats(snapshot);
  const chart = cycleTimeChart(snapshot.items, {
    windowDays: opts.days ?? DEFAULT_CYCLE_DAYS,
    now,
    ...(opts.agentId === undefined ? {} : { agentId: opts.agentId }),
  });
  if (chart.skipped > 0) {
    caveats.push(
      `${countOf(chart.skipped, "closed item")} had no usable claim time and ${chart.skipped === 1 ? "is" : "are"} not in the distribution.`
    );
  }
  return { ...envelope(snapshot, now, caveats, []), ...chart };
}
