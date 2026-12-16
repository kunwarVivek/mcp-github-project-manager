import { z } from "zod";

export const TrendPointSchema = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  open: z.number().int().nonnegative(),
  closed: z.number().int().nonnegative(),
  throughput: z.number().nonnegative(),
  cycleP50Hours: z.number().nonnegative().optional(),
  tokensUsed: z.number().nonnegative().optional(),
});
export type TrendPoint = z.infer<typeof TrendPointSchema>;

export const TrendsSchema = z.object({
  periodDays: z.number().int().positive(),
  series: z.array(TrendPointSchema),
  deltas: z.object({
    throughput: z.number().optional(),
    open: z.number().optional(),
    cycleP50Hours: z.number().optional(),
    tokensUsed: z.number().optional(),
  }),
});
export type Trends = z.infer<typeof TrendsSchema>;

function mean(values: number[]): number | undefined {
  return values.length === 0 ? undefined : values.reduce((a, b) => a + b, 0) / values.length;
}

function halfDelta(series: readonly TrendPoint[], pick: (p: TrendPoint) => number | undefined) {
  const mid = Math.floor(series.length / 2);
  const values = (part: readonly TrendPoint[]) =>
    part.map(pick).filter((v): v is number => v !== undefined);
  const before = mean(values(series.slice(0, mid)));
  const after = mean(values(series.slice(mid)));
  return before === undefined || after === undefined ? undefined : after - before;
}

/**
 * Sorts the series by day and derives deltas. `open` is last minus first; `throughput`,
 * `cycleP50Hours` and `tokensUsed` compare the mean of the later half with the earlier half
 * (positive = rose). A delta needs data in both halves, otherwise it is absent.
 */
export function buildTrends(periodDays: number, points: readonly TrendPoint[]): Trends {
  const series = [...points].sort((a, b) => a.day.localeCompare(b.day));
  const first = series[0];
  const last = series[series.length - 1];
  const deltas: Trends["deltas"] = {};
  if (first && last && series.length > 1) deltas.open = last.open - first.open;
  const throughput = halfDelta(series, (p) => p.throughput);
  if (throughput !== undefined) deltas.throughput = throughput;
  const cycle = halfDelta(series, (p) => p.cycleP50Hours);
  if (cycle !== undefined) deltas.cycleP50Hours = cycle;
  const tokens = halfDelta(series, (p) => p.tokensUsed);
  if (tokens !== undefined) deltas.tokensUsed = tokens;
  return { periodDays, series, deltas };
}
