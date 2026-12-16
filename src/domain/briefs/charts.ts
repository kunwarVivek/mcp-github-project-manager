import type { SnapshotItem, SnapshotIteration } from "../insights/snapshot";
import { type CycleTimeBasis, cycleTimePercentiles } from "./aggregations";

const MS_PER_DAY = 86_400_000;
const MS_PER_HOUR = 3_600_000;

export type ChartUnit = "items" | "points";

/**
 * What the charts read of a work item. A snapshot item fits as is; other sources (the project
 * analytics read) map onto it, so every surface draws its series with the functions below.
 */
export type ChartItem = Pick<
  SnapshotItem,
  "state" | "createdAt" | "closedAt" | "claimedAt" | "claimedBy" | "points" | "estimate" | "sprint"
>;

const round2 = (n: number) => Math.round(n * 100) / 100;

const startOf = (iteration: Pick<SnapshotIteration, "startDate">): number =>
  Date.parse(
    iteration.startDate.length === 10 ? `${iteration.startDate}T00:00:00Z` : iteration.startDate
  );
const endOf = (iteration: Pick<SnapshotIteration, "startDate" | "durationDays">): number =>
  startOf(iteration) + iteration.durationDays * MS_PER_DAY;
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Size in points when every item carries an estimate, else plain item counts: one unit per chart. */
function unitOf(items: readonly ChartItem[]): ChartUnit {
  return items.length > 0 && items.every((i) => (i.points ?? i.estimate) !== undefined)
    ? "points"
    : "items";
}
const sizeIn = (item: ChartItem, unit: ChartUnit): number =>
  unit === "items" ? 1 : (item.points ?? item.estimate ?? 0);

// ---------------------------------------------------------------- velocity

export interface VelocitySprint {
  id: string;
  title: string;
  startDate: string;
  /** Last day of the sprint (inclusive). */
  endDate: string;
  inProgress: boolean;
  /** Work assigned to the sprint, in the chart's unit. */
  committed: number;
  /** Closed part of it. */
  completed: number;
}

export interface VelocityChart {
  unit: ChartUnit;
  /** Oldest first. */
  sprints: VelocitySprint[];
  /** Mean completed over the finished sprints; absent when none has finished. */
  averageCompleted?: number;
}

/** Committed against completed work of the last `lastN` sprints that have started. */
export function velocityChart(
  items: readonly ChartItem[],
  iterations: readonly SnapshotIteration[],
  lastN: number,
  now: Date,
  /** Count points or items; default: points when every item is estimated, else items. */
  forcedUnit?: ChartUnit
): VelocityChart {
  const started = iterations
    .filter((i) => startOf(i) <= now.getTime())
    .sort((a, b) => startOf(a) - startOf(b))
    .slice(-Math.max(1, lastN));
  const ids = new Set(started.map((i) => i.id));
  const scoped = items.filter((i) => i.sprint !== undefined && ids.has(i.sprint.iterationId));
  const unit = forcedUnit ?? unitOf(scoped);
  const sprints = started.map((iteration): VelocitySprint => {
    const own = scoped.filter((i) => i.sprint?.iterationId === iteration.id);
    const sum = (list: readonly ChartItem[]) => list.reduce((s, i) => s + sizeIn(i, unit), 0);
    return {
      id: iteration.id,
      title: iteration.title,
      startDate: isoDay(startOf(iteration)),
      endDate: isoDay(endOf(iteration) - MS_PER_DAY),
      inProgress: endOf(iteration) > now.getTime(),
      committed: round2(sum(own)),
      completed: round2(sum(own.filter((i) => i.state === "closed"))),
    };
  });
  const finished = sprints.filter((s) => !s.inProgress);
  return {
    unit,
    sprints,
    ...(finished.length === 0
      ? {}
      : {
          averageCompleted: round2(finished.reduce((s, x) => s + x.completed, 0) / finished.length),
        }),
  };
}

// ---------------------------------------------------------------- burndown

export interface BurndownDay {
  date: string;
  /** Open work at the end of the day; absent for a day that has not ended its start yet. */
  remaining?: number;
  /** Scope at the end of the day; absent for a future day. */
  scope?: number;
  /** The straight line from the starting scope to zero at the end of the last day. */
  ideal: number;
}

export interface ScopeChange {
  date: string;
  /** Work that entered the sprint that day (created after it started), in the chart's unit. */
  added: number;
}

export interface BurndownChart {
  unit: ChartUnit;
  sprint: { id: string; title: string; startDate: string; endDate: string };
  /** Scope when the sprint started: what the ideal line burns down. */
  startScope: number;
  days: BurndownDay[];
  scopeChanges: ScopeChange[];
}

/**
 * Remaining work per day of `iteration` against the ideal line. An item counts in scope from the
 * day it was created or, if older, from the sprint start; it counts as done from the end of the
 * day it closed. Items moved in from elsewhere and scope removed are not observable.
 */
export function burndownChart(
  items: readonly ChartItem[],
  iteration: SnapshotIteration,
  now: Date,
  forcedUnit?: ChartUnit
): BurndownChart {
  const scoped = items.filter((i) => i.sprint?.iterationId === iteration.id);
  const unit = forcedUnit ?? unitOf(scoped);
  const start = startOf(iteration);
  const count = iteration.durationDays;
  const created = (i: ChartItem) => Date.parse(i.createdAt);
  const startScope = scoped
    .filter((i) => !(created(i) > start))
    .reduce((s, i) => s + sizeIn(i, unit), 0);

  const days: BurndownDay[] = [];
  const changes = new Map<string, number>();
  for (let d = 0; d < count; d++) {
    const dayStart = start + d * MS_PER_DAY;
    const dayEnd = dayStart + MS_PER_DAY;
    const ideal = round2(startScope * (1 - (d + 1) / count));
    if (dayStart > now.getTime()) {
      days.push({ date: isoDay(dayStart), ideal });
      continue;
    }
    let scope = 0;
    let remaining = 0;
    for (const item of scoped) {
      if (created(item) >= dayEnd && created(item) > start) continue;
      const size = sizeIn(item, unit);
      scope += size;
      const closed = item.closedAt === undefined ? Number.NaN : Date.parse(item.closedAt);
      if (!(item.state === "closed" && closed < dayEnd)) remaining += size;
      if (created(item) > start && created(item) >= dayStart) {
        changes.set(isoDay(dayStart), (changes.get(isoDay(dayStart)) ?? 0) + size);
      }
    }
    days.push({
      date: isoDay(dayStart),
      remaining: round2(remaining),
      scope: round2(scope),
      ideal,
    });
  }
  return {
    unit,
    sprint: {
      id: iteration.id,
      title: iteration.title,
      startDate: isoDay(start),
      endDate: isoDay(endOf(iteration) - MS_PER_DAY),
    },
    startScope: round2(startScope),
    days,
    scopeChanges: [...changes.entries()]
      .map(([date, added]) => ({ date, added: round2(added) }))
      .filter((c) => c.added > 0),
  };
}

// ---------------------------------------------------------------- cycle time

export interface CycleTimeChart {
  /** `claimed` = work time (claim to close); `created` = lead time (creation to close). */
  basis: CycleTimeBasis;
  /** Look-back window of the closed work that counts. */
  windowDays: number;
  /** The agent the distribution is about; absent = the whole team. */
  agentId?: string;
  count: number;
  /** Closed in the window but without a claim time (or closed before it): not measurable. */
  skipped: number;
  p50Hours?: number;
  p85Hours?: number;
  /** Every measured claimed-to-closed duration, ascending. */
  hours: number[];
}

/** Claimed-to-closed durations of the work closed in the last `windowDays`, for one agent or the team. */
export function cycleTimeChart(
  items: readonly ChartItem[],
  options: { windowDays: number; now: Date; agentId?: string; basis?: CycleTimeBasis }
): CycleTimeChart {
  const basis = options.basis ?? "claimed";
  const from = options.now.getTime() - options.windowDays * MS_PER_DAY;
  const closed = items.filter(
    (i) =>
      i.state === "closed" &&
      i.closedAt !== undefined &&
      Date.parse(i.closedAt) >= from &&
      Date.parse(i.closedAt) <= options.now.getTime() &&
      (options.agentId === undefined || i.claimedBy === options.agentId)
  );
  const stats = cycleTimePercentiles(closed, basis);
  const hours = closed
    .flatMap((i) => {
      const start = Date.parse((basis === "created" ? i.createdAt : i.claimedAt) ?? "");
      const end = Date.parse(i.closedAt ?? "");
      return Number.isNaN(start) || Number.isNaN(end) || end < start
        ? []
        : [round2((end - start) / MS_PER_HOUR)];
    })
    .sort((a, b) => a - b);
  return {
    basis,
    windowDays: options.windowDays,
    ...(options.agentId === undefined ? {} : { agentId: options.agentId }),
    count: stats.count,
    skipped: stats.skipped,
    ...(stats.p50Hours === undefined ? {} : { p50Hours: stats.p50Hours }),
    ...(stats.p85Hours === undefined ? {} : { p85Hours: stats.p85Hours }),
    hours,
  };
}
