import type { InsightSeverity } from "./types";

export interface InsightBands {
  /** score >= critical */
  critical: number;
  /** score >= high */
  high: number;
  /** score >= medium; below is low */
  medium: number;
}

export const DEFAULT_INSIGHT_BANDS: InsightBands = { critical: 75, high: 50, medium: 25 };

/** Bands must be strictly descending inside (0, 100]. */
export function validateBands(bands: InsightBands): boolean {
  return (
    bands.critical <= 100 &&
    bands.critical > bands.high &&
    bands.high > bands.medium &&
    bands.medium > 0
  );
}

function unit(x: number): number {
  if (Number.isNaN(x)) return 0;
  return Math.min(1, Math.max(0, x));
}

/**
 * `score = 100 * impact * urgency * confidence`, each input clamped to [0,1],
 * rounded to an integer. Monotonic non-decreasing in every input. Deterministic;
 * no model involved.
 */
export function scoreInsight(impact: number, urgency: number, confidence: number): number {
  return Math.round(100 * unit(impact) * unit(urgency) * unit(confidence));
}

export function bandForScore(
  score: number,
  bands: InsightBands = DEFAULT_INSIGHT_BANDS
): InsightSeverity {
  if (score >= bands.critical) return "critical";
  if (score >= bands.high) return "high";
  if (score >= bands.medium) return "medium";
  return "low";
}

/**
 * Urgency from time-to-breach in hours: breached (<=0) 1.0, <=24h 0.9, <=3d 0.7,
 * <=7d 0.5, otherwise (or unknown) 0.2.
 */
export function urgencyFromHoursToBreach(hours: number | undefined): number {
  if (hours === undefined || Number.isNaN(hours)) return 0.2;
  if (hours <= 0) return 1;
  if (hours <= 24) return 0.9;
  if (hours <= 72) return 0.7;
  if (hours <= 168) return 0.5;
  return 0.2;
}

/**
 * Urgency for a condition with no due date, from how far past its threshold it is
 * (`overRatio` = value / threshold - 1; 0 = just over, 3 = four times the threshold).
 * Just over the threshold 0.4, rising linearly to 1.0 at three times over, so a
 * long-neglected item outranks a fresh one instead of tying with it.
 */
export function urgencyFromAge(overRatio: number): number {
  if (Number.isNaN(overRatio)) return 0.4;
  return 0.4 + 0.6 * unit(overRatio / 3);
}

const SEVERITY_RANK: Record<InsightSeverity, number> = { critical: 3, high: 2, medium: 1, low: 0 };

export function severityRank(severity: InsightSeverity): number {
  return SEVERITY_RANK[severity];
}

export function meetsMinSeverity(severity: InsightSeverity, min: InsightSeverity): boolean {
  return SEVERITY_RANK[severity] >= SEVERITY_RANK[min];
}

/** A snoozed/acked insight resurfaces when its score rises this much above the recorded one. */
export const RESURFACE_SCORE_DELTA = 20;

export function hasWorsened(
  previousScore: number,
  currentScore: number,
  delta = RESURFACE_SCORE_DELTA
): boolean {
  return currentScore - previousScore >= delta;
}
