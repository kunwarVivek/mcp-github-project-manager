import { buildTrends, type TrendPoint, type TrendsBrief } from "../../domain/briefs";
import { type DailyDigest, orderedSeries } from "../../domain/history";
import { countOf } from "../../domain/text";
import { snapshotCaveats } from "./helpers";
import { envelope } from "./shared";
import type { BriefDeps } from "./types";

/** Daily project history (K1): `HistoryService.series` satisfies it. */
export interface HistoryDeps {
  history?: { series(projectId: string, days: number): Promise<DailyDigest[]> };
}

const DEFAULT_PERIOD_DAYS = 14;

/**
 * Tokens spent per day: the rise of each budget owner's cumulative counter since the previous
 * recorded day (a counter that fell was reset, so everything on it is new spend; an owner not
 * seen before counts its whole counter). Absent for the first day, which has no baseline.
 */
function dailySpend(days: readonly DailyDigest[]): Map<string, number> {
  const spend = new Map<string, number>();
  for (let i = 1; i < days.length; i++) {
    const before = new Map(
      (days[i - 1] as DailyDigest).budgets.map((b) => [b.ownerId, b.usedTokens])
    );
    const day = days[i] as DailyDigest;
    spend.set(
      day.day,
      day.budgets.reduce((sum, b) => {
        const prev = before.get(b.ownerId);
        return (
          sum + (prev === undefined || b.usedTokens < prev ? b.usedTokens : b.usedTokens - prev)
        );
      }, 0)
    );
  }
  return spend;
}

/** Per-day series of open/closed counts, throughput, cycle time and token spend, with deltas. */
export async function trendsBrief(
  deps: BriefDeps & HistoryDeps,
  projectId: string,
  opts: { periodDays?: number } = {}
): Promise<TrendsBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const periodDays = opts.periodDays ?? DEFAULT_PERIOD_DAYS;
  const caveats = snapshotCaveats(snapshot);

  if (deps.history === undefined) {
    caveats.push("No daily history is recorded, so no trend can be shown.");
    return { ...envelope(snapshot, now, caveats, []), ...buildTrends(periodDays, []) };
  }
  const days = orderedSeries(await deps.history.series(projectId, periodDays));
  const spend = dailySpend(days);
  const points: TrendPoint[] = days.map((d) => {
    const tokens = spend.get(d.day);
    return {
      day: d.day,
      open: d.counts.open,
      closed: d.counts.closed,
      throughput: d.closedToday,
      ...(d.cycleP50Hours === undefined ? {} : { cycleP50Hours: d.cycleP50Hours }),
      ...(tokens === undefined ? {} : { tokensUsed: tokens }),
    };
  });

  const first = days[0];
  if (days.length < 2) {
    caveats.push(
      first === undefined
        ? "History has no recorded day yet, so no trend can be shown."
        : `History starts ${first.day}; a trend needs at least 2 recorded days.`
    );
  } else if (first !== undefined && days.length < periodDays) {
    caveats.push(
      `History starts ${first.day}: ${countOf(days.length, "day")} recorded of the ${periodDays} requested.`
    );
  }
  const truncated = days.filter((d) => d.truncated).length;
  if (truncated > 0) {
    caveats.push(
      `${countOf(truncated, "day")} came from a capped snapshot, so its counts are a lower bound.`
    );
  }
  caveats.push(
    "Throughput, cycle time and token spend deltas compare the mean of the later half of the period with the earlier half; open is last day minus first."
  );
  return { ...envelope(snapshot, now, caveats, []), ...buildTrends(periodDays, points) };
}
