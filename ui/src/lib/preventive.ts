import type { Insight } from "../../../src/domain/insights";
import { formatDate, formatMinutes, formatRelative } from "./format";

/**
 * Insights that forecast trouble before it lands. A reader acts on these first: the call they
 * carry still prevents the problem, where a reactive insight can only repair it.
 */
export const PREVENTIVE_TYPES = [
  "agent_stale_soon",
  "claim_at_risk",
  "review_sla_forecast",
  "release_unlikely",
  "scope_creep",
  "single_point_of_failure",
] as const;

export type PreventiveType = (typeof PREVENTIVE_TYPES)[number];

export function isPreventive(insight: Pick<Insight, "type">): boolean {
  return (PREVENTIVE_TYPES as readonly string[]).includes(insight.type);
}

type Orderable = Pick<Insight, "type" | "forecast">;

function breachMs(insight: Orderable): number {
  const at = insight.forecast?.breachAt;
  const ms = at === undefined ? Number.NaN : Date.parse(at);
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

/**
 * Forecasts split from what already happened. Forecasts are ordered by the breach they predict,
 * soonest first (no date = last); everything else keeps the server's ranking.
 */
export function splitPreventive<T extends Orderable>(
  items: readonly T[]
): { preventive: T[]; reactive: T[] } {
  const preventive = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => isPreventive(item))
    .sort((a, b) => breachMs(a.item) - breachMs(b.item) || a.index - b.index)
    .map(({ item }) => item);
  return { preventive, reactive: items.filter((item) => !isPreventive(item)) };
}

/** Forecasts first, then the rest, each in their own order. */
export function orderPreventiveFirst<T extends Orderable>(items: readonly T[]): T[] {
  const { preventive, reactive } = splitPreventive(items);
  return [...preventive, ...reactive];
}

export interface BreachView {
  /** "Expected Dec 18 (in 2 d)" or "Expected date unknown". */
  text: string;
  /** Under an hour away, or already past: the call cannot wait. */
  imminent: boolean;
  /** Hours until the breach; undefined when the forecast names no date. */
  hoursLeft?: number;
}

export function breachView(insight: Pick<Insight, "forecast">, now: Date): BreachView {
  const at = insight.forecast?.breachAt;
  if (at === undefined || Number.isNaN(Date.parse(at))) {
    return { text: "Breach date not forecast", imminent: false };
  }
  const hoursLeft = (Date.parse(at) - now.getTime()) / 3_600_000;
  return {
    text:
      hoursLeft < 0
        ? `Expected ${formatDate(at)}, ${formatMinutes(-hoursLeft * 60)} ago`
        : `Expected ${formatDate(at)} (${formatRelative(at, now)})`,
    imminent: hoursLeft <= 1,
    hoursLeft,
  };
}
