import type {
  BurndownChart,
  CycleTimeChart,
  VelocityChart,
} from "../../../src/domain/briefs/charts";
import { formatMinutes, pluralize } from "./format";

/**
 * Pure geometry and wording for the hand-rolled SVG charts. A chart maps its series onto a
 * `width` x `height` box (y grows downward, so larger values sit higher); the molecules only draw
 * what this returns, and every chart also gets a sentence and a table so the picture is never the
 * only carrier of a number.
 */

export interface Frame {
  width: number;
  height: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export const DEFAULT_FRAME: Frame = {
  width: 480,
  height: 220,
  left: 36,
  right: 12,
  top: 12,
  bottom: 32,
};

const round = (n: number) => Math.round(n * 100) / 100;
const round1 = (n: number) => Math.round(n * 10) / 10;

/** The smallest 1, 2, 5 x 10^k at or above `value`: a tidy bin width or axis top. */
function niceStep(value: number): number {
  if (!(value > 0)) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 5, 10]) {
    if (step * magnitude >= value) return step * magnitude;
  }
  return 10 * magnitude;
}

/** An axis top for counts: tidy and at least 1. */
export const niceCeil = (value: number): number => Math.max(1, niceStep(value));

const innerWidth = (f: Frame) => f.width - f.left - f.right;
const innerHeight = (f: Frame) => f.height - f.top - f.bottom;

const yOf = (f: Frame, value: number, max: number) =>
  round(f.top + (1 - Math.min(value, max) / max) * innerHeight(f));

export interface AxisTick {
  value: number;
  y: number;
}

function yTicks(f: Frame, max: number): AxisTick[] {
  return [0, max / 2, max].map((value) => ({ value: round1(value), y: yOf(f, value, max) }));
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

// ---------------------------------------------------------------- velocity

export interface BarGroup {
  label: string;
  inProgress: boolean;
  committed: Rect;
  completed: Rect;
}

export interface VelocityGeometry {
  max: number;
  ticks: AxisTick[];
  bars: BarGroup[];
  /** y of the average-completed line; absent until a sprint has finished. */
  averageY?: number;
  /** Where the x axis sits. */
  baseline: number;
}

/** Committed (wide, behind) and completed (narrow, front) bars per sprint, oldest first. */
export function velocityGeometry(chart: VelocityChart, f: Frame = DEFAULT_FRAME): VelocityGeometry {
  const max = niceCeil(Math.max(0, ...chart.sprints.flatMap((s) => [s.committed, s.completed])));
  const slot = chart.sprints.length === 0 ? 0 : innerWidth(f) / chart.sprints.length;
  const wide = Math.min(48, slot * 0.7);
  const narrow = wide * 0.55;
  const baseline = f.top + innerHeight(f);
  const rect = (centre: number, width: number, value: number): Rect => {
    const y = yOf(f, value, max);
    return { x: round(centre - width / 2), y, width: round(width), height: round(baseline - y) };
  };
  return {
    max,
    ticks: yTicks(f, max),
    baseline,
    bars: chart.sprints.map((s, i) => {
      const centre = f.left + slot * (i + 0.5);
      return {
        label: s.title,
        inProgress: s.inProgress,
        committed: rect(centre, wide, s.committed),
        completed: rect(centre, narrow, s.completed),
      };
    }),
    ...(chart.averageCompleted === undefined
      ? {}
      : { averageY: yOf(f, chart.averageCompleted, max) }),
  };
}

export interface ChartTable {
  columns: string[];
  rows: string[][];
}

const countIn = (n: number, unit: string) => `${round1(n)} ${unit}`;

export function velocitySummary(chart: VelocityChart): string {
  const last = chart.sprints[chart.sprints.length - 1];
  if (last === undefined) return "Velocity: no sprint has started yet.";
  const finished = chart.sprints.filter((s) => !s.inProgress);
  const parts = [
    `Velocity over ${pluralize(chart.sprints.length, "sprint")}: ${last.title} ${
      last.inProgress ? "so far " : ""
    }completed ${countIn(last.completed, chart.unit)} of ${countIn(last.committed, chart.unit)} committed.`,
  ];
  if (chart.averageCompleted !== undefined) {
    parts.push(
      `Average completed over ${pluralize(finished.length, "finished sprint")}: ${countIn(
        chart.averageCompleted,
        chart.unit
      )}.`
    );
  }
  return parts.join(" ");
}

export function velocityTable(chart: VelocityChart): ChartTable {
  return {
    columns: ["Sprint", "Dates", `Committed (${chart.unit})`, `Completed (${chart.unit})`, "State"],
    rows: chart.sprints.map((s) => [
      s.title,
      `${s.startDate} to ${s.endDate}`,
      String(s.committed),
      String(s.completed),
      s.inProgress ? "Running" : "Finished",
    ]),
  };
}

/** Why a velocity chart cannot say much yet; undefined when it can. */
export function velocityNote(chart: VelocityChart): string | undefined {
  if (chart.sprints.length === 0) {
    return "No sprint has started yet: velocity appears once one has.";
  }
  if (chart.averageCompleted === undefined) {
    return "No sprint has finished yet: no comparison yet.";
  }
  if (chart.sprints.length === 1) return "One sprint so far: no comparison yet.";
  return undefined;
}

// ---------------------------------------------------------------- burndown

export interface LinePoint {
  x: number;
  y: number;
}

export interface BurndownGeometry {
  max: number;
  ticks: AxisTick[];
  /** Straight line from the starting scope to zero. */
  idealPath: string;
  /** Remaining work from the sprint start to the last measured day; empty when none was measured. */
  remainingPath: string;
  /** The last measured point, for the end marker. */
  latest?: LinePoint;
  /** Days with a measurement (the starting point is not counted). */
  measuredDays: number;
  scopeMarks: Array<{ x: number; y: number; added: number; date: string }>;
  /** First, middle and last day labels. */
  xLabels: Array<{ x: number; text: string }>;
  baseline: number;
}

const toPath = (points: readonly LinePoint[]) =>
  points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x} ${p.y}`).join(" ");

/**
 * Index 0 is the start of the sprint (starting scope on both lines); index `i + 1` is the end of
 * day `i`. Future days draw only on the ideal line; a scope change is marked on the day it
 * arrived, at the height of that day's remaining work.
 */
export function burndownGeometry(chart: BurndownChart, f: Frame = DEFAULT_FRAME): BurndownGeometry {
  const days = chart.days;
  const steps = Math.max(1, days.length);
  const xAt = (index: number) => round(f.left + (index / steps) * innerWidth(f));
  const max = niceCeil(
    Math.max(chart.startScope, ...days.flatMap((d) => [d.remaining ?? 0, d.scope ?? 0]))
  );
  const point = (index: number, value: number): LinePoint => ({
    x: xAt(index),
    y: yOf(f, value, max),
  });
  const ideal = [point(0, chart.startScope), ...days.map((d, i) => point(i + 1, d.ideal))];
  const remaining = [
    point(0, chart.startScope),
    ...days.flatMap((d, i) => (d.remaining === undefined ? [] : [point(i + 1, d.remaining)])),
  ];
  const measuredDays = remaining.length - 1;
  const dayIndex = new Map(days.map((d, i) => [d.date, i]));
  const labelAt = (index: number) => {
    const day = days[Math.min(days.length - 1, Math.max(0, index - 1))];
    return { x: xAt(index), text: index === 0 ? chart.sprint.startDate : (day?.date ?? "") };
  };
  return {
    max,
    ticks: yTicks(f, max),
    baseline: f.top + innerHeight(f),
    idealPath: days.length === 0 ? "" : toPath(ideal),
    remainingPath: measuredDays === 0 ? "" : toPath(remaining),
    ...(measuredDays === 0 ? {} : { latest: remaining[remaining.length - 1] }),
    measuredDays,
    scopeMarks: chart.scopeChanges.flatMap((c) => {
      const index = dayIndex.get(c.date);
      const day = index === undefined ? undefined : days[index];
      if (index === undefined || day === undefined) return [];
      const p = point(index + 1, day.remaining ?? 0);
      return [{ x: p.x, y: p.y, added: c.added, date: c.date }];
    }),
    xLabels:
      days.length === 0
        ? []
        : [...new Set([0, Math.round(steps / 2), steps])].map((i) => labelAt(i)),
  };
}

export function burndownSummary(chart: BurndownChart): string {
  const measured = chart.days.filter((d) => d.remaining !== undefined);
  const last = measured[measured.length - 1];
  const base = `Burndown of ${chart.sprint.title}, ${chart.sprint.startDate} to ${chart.sprint.endDate}, starting scope ${countIn(chart.startScope, chart.unit)}.`;
  if (last === undefined || last.remaining === undefined) {
    return `${base} No day has been measured yet.`;
  }
  const delta = round1(last.remaining - last.ideal);
  const against =
    delta === 0
      ? "on the ideal line"
      : delta > 0
        ? `${countIn(delta, chart.unit)} behind the ideal line`
        : `${countIn(-delta, chart.unit)} ahead of the ideal line`;
  const added = chart.scopeChanges.reduce((n, c) => n + c.added, 0);
  return `${base} On ${last.date}, ${countIn(last.remaining, chart.unit)} remain, ${against}.${
    added > 0 ? ` ${countIn(added, chart.unit)} of scope was added during the sprint.` : ""
  }`;
}

export function burndownTable(chart: BurndownChart): ChartTable {
  const added = new Map(chart.scopeChanges.map((c) => [c.date, c.added]));
  return {
    columns: ["Day", `Remaining (${chart.unit})`, "Ideal", "Scope", "Scope added"],
    rows: chart.days.map((d) => [
      d.date,
      d.remaining === undefined ? "not yet" : String(d.remaining),
      String(d.ideal),
      d.scope === undefined ? "not yet" : String(d.scope),
      added.has(d.date) ? `+${added.get(d.date)}` : "",
    ]),
  };
}

/** Why a burndown cannot say much yet; undefined when it can. */
export function burndownNote(chart: BurndownChart): string | undefined {
  const measured = chart.days.filter((d) => d.remaining !== undefined).length;
  if (chart.startScope === 0 && measured <= 1) return "The sprint holds no work yet.";
  if (measured <= 1) return "Day one: no comparison yet. The line fills in as days close.";
  return undefined;
}

// ---------------------------------------------------------------- distribution

export interface DistributionBin {
  from: number;
  to: number;
  count: number;
}

/** Equal-width bins from zero; every value falls in exactly one, the largest in the last. */
export function distributionBins(
  values: readonly number[],
  targetBins = 8
): { step: number; bins: DistributionBin[] } {
  const finite = values.filter((v) => Number.isFinite(v) && v >= 0);
  if (finite.length === 0) return { step: 1, bins: [] };
  const max = Math.max(...finite);
  const step = niceStep(max / targetBins);
  const count = Math.floor(max / step) + 1;
  const bins = Array.from({ length: count }, (_, i) => ({
    from: round(i * step),
    to: round((i + 1) * step),
    count: 0,
  }));
  for (const v of finite) {
    const bin = bins[Math.min(count - 1, Math.floor(v / step))];
    if (bin !== undefined) bin.count += 1;
  }
  return { step, bins };
}

export interface DistributionGeometry {
  bars: Array<{ from: number; to: number; count: number; rect: Rect }>;
  markers: Array<{ key: "p50" | "p85"; x: number; value: number }>;
  /** Hour values under the x axis. */
  xLabels: Array<{ x: number; value: number }>;
  maxCount: number;
  baseline: number;
}

export function distributionGeometry(
  chart: Pick<CycleTimeChart, "hours" | "p50Hours" | "p85Hours">,
  f: Frame = DEFAULT_FRAME,
  targetBins = 8
): DistributionGeometry {
  const { bins } = distributionBins(chart.hours, targetBins);
  const domain = bins.length === 0 ? 1 : (bins[bins.length - 1] as DistributionBin).to;
  const maxCount = Math.max(1, ...bins.map((b) => b.count));
  const baseline = f.top + innerHeight(f);
  const xAt = (value: number) => round(f.left + (Math.min(value, domain) / domain) * innerWidth(f));
  const gap = 2;
  const markers: DistributionGeometry["markers"] = [];
  if (chart.p50Hours !== undefined) {
    markers.push({ key: "p50", x: xAt(chart.p50Hours), value: chart.p50Hours });
  }
  if (chart.p85Hours !== undefined) {
    markers.push({ key: "p85", x: xAt(chart.p85Hours), value: chart.p85Hours });
  }
  return {
    maxCount,
    baseline,
    bars: bins.map((b) => {
      const x = xAt(b.from);
      const y = round(f.top + (1 - b.count / maxCount) * innerHeight(f));
      return {
        ...b,
        rect: {
          x: round(x + gap / 2),
          y,
          width: Math.max(1, round(xAt(b.to) - x - gap)),
          height: round(baseline - y),
        },
      };
    }),
    markers,
    xLabels: bins.length === 0 ? [] : [0, domain / 2, domain].map((v) => ({ x: xAt(v), value: v })),
  };
}

export function distributionSummary(chart: CycleTimeChart): string {
  const subject = chart.agentId ?? "the team";
  if (chart.count === 0) {
    return `Cycle time of ${subject}: nothing closed with a claim time in the last ${pluralize(chart.windowDays, "day")}.`;
  }
  const marks = [
    chart.p50Hours === undefined ? undefined : `median ${formatMinutes(chart.p50Hours * 60)}`,
    chart.p85Hours === undefined
      ? undefined
      : `85th percentile ${formatMinutes(chart.p85Hours * 60)}`,
  ].filter((m): m is string => m !== undefined);
  return `Cycle time of ${subject} over ${pluralize(chart.count, "closed item")} in the last ${pluralize(chart.windowDays, "day")}: ${marks.join(", ")}.`;
}

export function distributionTable(chart: CycleTimeChart): ChartTable {
  return {
    columns: ["Claimed to closed", "Items"],
    rows: distributionBins(chart.hours).bins.map((b) => [
      `${formatMinutes(b.from * 60)} to ${formatMinutes(b.to * 60)}`,
      String(b.count),
    ]),
  };
}

/** Few closed items make percentiles rough; say so. */
export const MIN_RELIABLE_SAMPLE = 5;

export function distributionNote(chart: CycleTimeChart): string | undefined {
  if (chart.count === 0) {
    return `Nothing closed with a claim time in the last ${pluralize(chart.windowDays, "day")}: no comparison yet.`;
  }
  if (chart.count < MIN_RELIABLE_SAMPLE) {
    return `Only ${pluralize(chart.count, "closed item")}: the percentiles are rough.`;
  }
  return undefined;
}
