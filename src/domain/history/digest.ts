import { z } from "zod";

const isoDateTime = z.iso.datetime({ offset: true });
const count = z.number().int().nonnegative();

/** Calendar day `YYYY-MM-DD` (UTC), a real date. */
export const DaySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "day must be YYYY-MM-DD")
  .refine((day) => {
    const ms = Date.parse(`${day}T00:00:00Z`);
    return !Number.isNaN(ms) && new Date(ms).toISOString().startsWith(day);
  }, "day is not a calendar date");

export const MilestoneVerdictSchema = z.enum(["on_track", "at_risk", "off_track", "unknown"]);

/**
 * One project's state for one day: the append-only history record. One JSON line per
 * project per day; today's line is replaced as the day progresses, past days are never touched.
 */
export const DailyDigestSchema = z.object({
  projectId: z.string().min(1),
  day: DaySchema,
  generatedAt: isoDateTime,
  /** The snapshot behind this digest was capped: counts are a lower bound. */
  truncated: z.boolean(),
  counts: z.object({
    open: count,
    closed: count,
    inProgress: count,
    inReview: count,
    blocked: count,
    ready: count,
  }),
  closedToday: count,
  mergedPrsToday: count,
  milestones: z.array(
    z.object({
      number: z.number().int().positive(),
      title: z.string(),
      dueOn: isoDateTime.optional(),
      open: count,
      closed: count,
      forecastAt: isoDateTime.optional(),
      verdict: MilestoneVerdictSchema,
    })
  ),
  sprint: z
    .object({
      id: z.string(),
      title: z.string(),
      scope: count,
      completed: count,
      remaining: count,
      elapsedFraction: z.number().min(0).max(1),
    })
    .optional(),
  budgets: z.array(z.object({ ownerId: z.string(), usedTokens: count, totalTokens: count })),
  insights: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      severity: z.string(),
      score: z.number().min(0).max(100),
    })
  ),
  cycleP50Hours: z.number().nonnegative().optional(),
});
export type DailyDigest = z.infer<typeof DailyDigestSchema>;

/** Numeric per-day metrics `deltaVsPrevious` can compare. */
export type DigestMetric =
  | keyof DailyDigest["counts"]
  | "closedToday"
  | "mergedPrsToday"
  | "cycleP50Hours";

const DAY_MS = 86_400_000;

export function dayIndex(day: string): number {
  return Math.round(Date.parse(`${day}T00:00:00Z`) / DAY_MS);
}

export function dayFromIndex(index: number): string {
  return new Date(index * DAY_MS).toISOString().slice(0, 10);
}

/** UTC calendar day of an instant. */
export function dayOf(instant: Date): string {
  return instant.toISOString().slice(0, 10);
}

/** Days between two calendar days (`to` - `from`). */
export function daysBetween(from: string, to: string): number {
  return dayIndex(to) - dayIndex(from);
}

/** Ascending by day, one digest per day (the later entry wins). Input is not mutated. */
export function orderedSeries(series: readonly DailyDigest[]): DailyDigest[] {
  const byDay = new Map<string, DailyDigest>();
  for (const digest of series) byDay.set(digest.day, digest);
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

function metricOf(digest: DailyDigest, metric: DigestMetric): number | undefined {
  if (metric === "closedToday" || metric === "mergedPrsToday" || metric === "cycleP50Hours") {
    return digest[metric];
  }
  return digest.counts[metric];
}

export interface MetricDelta {
  metric: DigestMetric;
  currentDay: string;
  current: number;
  /** The day actually compared against: the nearest recorded day on or before the target, never a later one. */
  previousDay: string;
  previous: number;
  delta: number;
  /** Days between the wanted day (`currentDay - periodDays`) and `previousDay`; 0 when it was recorded. */
  gapDays: number;
}

/**
 * Change of `metric` between the latest digest and the digest `periodDays` earlier.
 * A missing day falls back to the nearest earlier recorded day (reported as `gapDays`);
 * `undefined` when the series has no usable pair (no earlier day within `periodDays` of the
 * target, or the metric is absent on either side). A gap never invents a value.
 */
export function deltaVsPrevious(
  series: readonly DailyDigest[],
  metric: DigestMetric,
  periodDays: number
): MetricDelta | undefined {
  const days = orderedSeries(series);
  const latest = days[days.length - 1];
  if (latest === undefined) return undefined;
  const current = metricOf(latest, metric);
  if (current === undefined) return undefined;
  const target = dayIndex(latest.day) - periodDays;
  for (let i = days.length - 2; i >= 0; i--) {
    const candidate = days[i] as DailyDigest;
    const index = dayIndex(candidate.day);
    if (index > target) continue;
    const gapDays = target - index;
    if (gapDays > periodDays) return undefined;
    const previous = metricOf(candidate, metric);
    if (previous === undefined) continue;
    return {
      metric,
      currentDay: latest.day,
      current,
      previousDay: candidate.day,
      previous,
      delta: current - previous,
      gapDays,
    };
  }
  return undefined;
}

interface Used {
  day: string;
  used: number;
}

/** Tokens added between consecutive points; a drop (a budget reset) is not negative spend. */
function addedTokens(points: readonly Used[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.max(0, (points[i] as Used).used - (points[i - 1] as Used).used);
  }
  return total;
}

function windowOf(days: readonly DailyDigest[], windowDays: number): DailyDigest[] {
  const latest = days[days.length - 1];
  if (latest === undefined) return [];
  const from = dayIndex(latest.day) - windowDays;
  return days.filter((d) => dayIndex(d.day) >= from);
}

export interface BurnRate {
  ownerId: string;
  tokensPerDay: number;
  fromDay: string;
  toDay: string;
}

/**
 * Tokens per day spent by one budget owner over the last `windowDays`, measured between the
 * first and last day recorded in the window (missing days widen the span, they are not zeros).
 * `undefined` with fewer than two recorded days for the owner.
 */
export function burnRate(
  series: readonly DailyDigest[],
  ownerId: string,
  windowDays: number
): BurnRate | undefined {
  const points: Used[] = [];
  for (const digest of windowOf(orderedSeries(series), windowDays)) {
    const budget = digest.budgets.find((b) => b.ownerId === ownerId);
    if (budget) points.push({ day: digest.day, used: budget.usedTokens });
  }
  const first = points[0];
  const last = points[points.length - 1];
  if (first === undefined || last === undefined || points.length < 2) return undefined;
  const span = daysBetween(first.day, last.day);
  return {
    ownerId,
    tokensPerDay: addedTokens(points) / span,
    fromDay: first.day,
    toDay: last.day,
  };
}

export interface ForecastDrift {
  milestoneNumber: number;
  firstDay: string;
  lastDay: string;
  firstForecastAt: string;
  lastForecastAt: string;
  /** Positive: the forecast moved later (slipping); negative: earlier. */
  driftDays: number;
}

/**
 * How far a milestone's forecast moved between the first and the last day it had one.
 * Days without a forecast are skipped; `undefined` with fewer than two forecasts.
 */
export function forecastDrift(
  series: readonly DailyDigest[],
  milestoneNumber: number
): ForecastDrift | undefined {
  const points: { day: string; forecastAt: string }[] = [];
  for (const digest of orderedSeries(series)) {
    const milestone = digest.milestones.find((m) => m.number === milestoneNumber);
    if (milestone?.forecastAt) points.push({ day: digest.day, forecastAt: milestone.forecastAt });
  }
  const first = points[0];
  const last = points[points.length - 1];
  if (first === undefined || last === undefined || points.length < 2) return undefined;
  return {
    milestoneNumber,
    firstDay: first.day,
    lastDay: last.day,
    firstForecastAt: first.forecastAt,
    lastForecastAt: last.forecastAt,
    driftDays: (Date.parse(last.forecastAt) - Date.parse(first.forecastAt)) / DAY_MS,
  };
}

export interface MilestoneCommitment {
  /** First recorded day that includes the milestone: the commitment baseline. */
  baselineDay: string;
  /** The due date recorded on the baseline-most day that had one. */
  originalDueOn?: string;
  /** Days the forecast moved over the last 7 days up to `today`; absent with fewer than two forecasts in it. */
  slipDelta7d?: number;
  /** Items (open + closed) now minus at the baseline day. */
  scopeAddedSinceBaseline: number;
}

/**
 * A milestone's commitment baseline from the recorded series: its earliest recorded due date,
 * how its forecast moved in the last 7 days (via {@link forecastDrift}) and how its scope grew
 * since it was first recorded. `undefined` when no recorded day includes the milestone.
 */
export function milestoneCommitment(
  series: readonly DailyDigest[],
  milestoneNumber: number,
  today: string,
  totalNow: number
): MilestoneCommitment | undefined {
  const ordered = orderedSeries(series);
  const rows = ordered
    .map((d) => ({ day: d.day, m: d.milestones.find((x) => x.number === milestoneNumber) }))
    .filter((r): r is { day: string; m: NonNullable<(typeof r)["m"]> } => r.m !== undefined);
  const first = rows[0];
  if (first === undefined) return undefined;
  const originalDueOn = rows.find((r) => r.m.dueOn !== undefined)?.m.dueOn;
  const from = dayIndex(today) - 7;
  const recent = ordered.filter((d) => dayIndex(d.day) >= from);
  const drift = forecastDrift(recent, milestoneNumber);
  return {
    baselineDay: first.day,
    ...(originalDueOn !== undefined ? { originalDueOn } : {}),
    ...(drift !== undefined ? { slipDelta7d: Math.round(drift.driftDays) } : {}),
    scopeAddedSinceBaseline: totalNow - (first.m.open + first.m.closed),
  };
}

export interface CostPerOutcome {
  windowDays: number;
  /** Tokens spent across all owners between recorded days of the window. */
  tokens: number;
  closedItems: number;
  mergedPrs: number;
  tokensPerClosedItem?: number;
  tokensPerMergedPr?: number;
  /** Days of the window with no digest: their outcomes are not in the counts. */
  missingDays: number;
}

/**
 * Tokens spent per outcome over the last `windowDays` (days after `latest - windowDays`).
 * Spend is the positive growth of each owner's used tokens between its recorded days; outcomes
 * are summed from the recorded days. A ratio is absent when its outcome count is zero, and
 * `undefined` when fewer than two days are recorded (no spend can be measured).
 */
export function costPerOutcome(
  series: readonly DailyDigest[],
  windowDays: number
): CostPerOutcome | undefined {
  const days = windowOf(orderedSeries(series), windowDays);
  const latest = days[days.length - 1];
  if (latest === undefined || days.length < 2) return undefined;
  const owners = new Set(days.flatMap((d) => d.budgets.map((b) => b.ownerId)));
  let tokens = 0;
  for (const ownerId of owners) {
    const points: Used[] = [];
    for (const digest of days) {
      const budget = digest.budgets.find((b) => b.ownerId === ownerId);
      if (budget) points.push({ day: digest.day, used: budget.usedTokens });
    }
    tokens += addedTokens(points);
  }
  const first = dayIndex(latest.day) - windowDays;
  const counted = days.filter((d) => dayIndex(d.day) > first);
  const closedItems = counted.reduce((sum, d) => sum + d.closedToday, 0);
  const mergedPrs = counted.reduce((sum, d) => sum + d.mergedPrsToday, 0);
  return {
    windowDays,
    tokens,
    closedItems,
    mergedPrs,
    ...(closedItems > 0 ? { tokensPerClosedItem: tokens / closedItems } : {}),
    ...(mergedPrs > 0 ? { tokensPerMergedPr: tokens / mergedPrs } : {}),
    missingDays: windowDays - counted.length,
  };
}
