import type { SprintBurndownResult, SprintVelocityResult } from "../../domain/analytics-types";
import {
  type BurndownChartBrief,
  burndownChart,
  type CycleTimeChartBrief,
  cycleTimeChart,
  itemBelongsTo,
  type VelocityChartBrief,
  velocityChart,
} from "../../domain/briefs";
import { ValidationError } from "../../domain/errors";
import { countOf } from "../../domain/text";
import { burndownVerdict, velocityVerdict } from "../analytics-verdicts";
import { isComplete, snapshotCaveats } from "./helpers";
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
  // The agent's work is attributed as the scorecards do: closed review-loop work has no claim
  // holder, so its hand-over comment (or the registry's task pointer) names the agent. An agent the
  // registry no longer lists still owns the closed work its hand-overs name.
  const agent =
    opts.agentId === undefined
      ? undefined
      : (snapshot.agents.find((a) => a.id === opts.agentId) ?? { id: opts.agentId });
  const chart = {
    ...cycleTimeChart(
      agent === undefined
        ? snapshot.items
        : snapshot.items.filter((item) => itemBelongsTo(item, agent)),
      { windowDays: opts.days ?? DEFAULT_CYCLE_DAYS, now }
    ),
    ...(agent === undefined ? {} : { agentId: agent.id }),
  };
  if (chart.skipped > 0) {
    caveats.push(
      `${countOf(chart.skipped, "closed item")} had no usable claim time and ${chart.skipped === 1 ? "is" : "are"} not in the distribution.`
    );
  }
  return { ...envelope(snapshot, now, caveats, []), ...chart };
}

/** What the `analytics` sprint reports read of a snapshot: the same items, cap and clock as the charts. */
function reportBase(snapshot: Awaited<ReturnType<BriefDeps["snapshots"]["take"]>>, now: Date) {
  return {
    projectId: snapshot.meta.projectId,
    generatedAt: now.toISOString(),
    itemCount: snapshot.items.length,
    truncated: snapshot.meta.truncation.items === true,
    snapshot: { takenAt: snapshot.meta.takenAt, complete: isComplete(snapshot) },
  };
}

/**
 * `analytics.sprint_velocity`: the dashboard velocity chart (one unit rule, one closed rule, the
 * snapshot's item cap) drawn once per unit so item and point totals are both reported; `unit`
 * and `averageCompleted` are the chart's own.
 */
export async function sprintVelocityReport(
  deps: BriefDeps,
  projectId: string,
  opts: { lastN?: number } = {}
): Promise<SprintVelocityResult> {
  const lastN = opts.lastN ?? DEFAULT_LAST_N;
  if (!Number.isInteger(lastN) || lastN < 1) {
    throw new ValidationError(`lastN must be a positive integer, got ${lastN}`);
  }
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const chart = velocityChart(snapshot.items, snapshot.iterations, lastN, now);
  const byItems = velocityChart(snapshot.items, snapshot.iterations, lastN, now, "items");
  const byPoints = velocityChart(snapshot.items, snapshot.iterations, lastN, now, "points");
  const figures = {
    ...reportBase(snapshot, now),
    unit: chart.unit,
    iterations: byItems.sprints.map((sprint, index) => ({
      iterationId: sprint.id,
      title: sprint.title,
      startDate: sprint.startDate,
      endDate: sprint.endDate,
      inProgress: sprint.inProgress,
      committedItems: sprint.committed,
      completedItems: sprint.completed,
      committedPoints: byPoints.sprints[index].committed,
      completedPoints: byPoints.sprints[index].completed,
    })),
    averageCompleted: chart.averageCompleted ?? null,
  };
  const verdict = velocityVerdict(figures);
  if (chart.sprints.length > 0) {
    verdict.caveats.push(
      "Committed is the work assigned to each sprint now: work moved out of a sprint before it ended is not counted."
    );
  }
  return { ...figures, ...verdict };
}

/**
 * `analytics.sprint_burndown`: the dashboard burndown chart of `sprintId`, else the sprint running
 * now. `totalScope` is the scope today (the last day that has started); `scopeAdded` is what
 * entered after the start, so the ideal line (drawn from the starting scope) reads against it.
 */
export async function sprintBurndownReport(
  deps: BriefDeps,
  projectId: string,
  sprintId?: string
): Promise<SprintBurndownResult> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const base = reportBase(snapshot, now);
  let iteration: ReturnType<typeof requireIteration>;
  try {
    iteration = requireIteration(snapshot, now, sprintId);
  } catch (error) {
    if (sprintId === undefined && error instanceof ValidationError) {
      const none = {
        ...base,
        unit: "items" as const,
        iteration: null,
        totalScope: 0,
        scopeAdded: 0,
        days: [],
      };
      return { ...none, ...burndownVerdict(none) };
    }
    throw error;
  }
  const chart = burndownChart(snapshot.items, iteration, now);
  const today = [...chart.days].reverse().find((d) => d.scope !== undefined);
  const figures = {
    ...base,
    unit: chart.unit,
    iteration: chart.sprint,
    totalScope: today?.scope ?? chart.startScope,
    scopeAdded: round2(chart.scopeChanges.reduce((s, c) => s + c.added, 0)),
    days: chart.days.map((d) => ({ date: d.date, remaining: d.remaining ?? null, ideal: d.ideal })),
  };
  const verdict = burndownVerdict(figures);
  verdict.caveats.push(
    "Scope is rebuilt from creation dates: work created after the sprint started counts as added that day; work moved in from elsewhere and scope removed are not observable."
  );
  return { ...figures, ...verdict };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
