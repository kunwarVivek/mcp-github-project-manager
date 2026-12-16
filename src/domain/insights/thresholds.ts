import { z } from "zod";

/**
 * Every tunable number the detectors and review-SLA readers use. They read the effective values
 * (these defaults plus the team policy's `insights.thresholds` overrides) and nothing else: no
 * literal thresholds in detector bodies. Units are in the field names.
 */
export interface InsightThresholds {
  /** Window over which a milestone's completion rate is measured. */
  milestoneThroughputWindowDays: number;
  /** Late projections up to this many days are "at risk"; beyond, "off track". */
  milestoneAtRiskSlipDays: number;
  /** Open issue count at which a slipping milestone has full impact. */
  milestoneFullImpactItems: number;
  /** Sprint burndown tolerance as a fraction of scope behind the ideal line. */
  sprintBehindOnTrack: number;
  sprintBehindAtRisk: number;
  /** Throughput drop: the recent window against the mean of the baseline window. */
  throughputRecentDays: number;
  throughputBaselineDays: number;
  /** Baseline must close at least this many items per week for a drop to mean anything. */
  throughputMinBaselinePerWeek: number;
  /** Fractional drop (0-1) that fires the insight. */
  throughputDropFraction: number;
  /** Cycle-time outlier: closed-item sample window, minimum sample, p90 multiple, floor. */
  cycleTimeWindowDays: number;
  cycleTimeMinSamples: number;
  cycleTimeP90Multiple: number;
  cycleTimeMinAgeDays: number;
  /** In-progress items per owner above which the owner is overloaded. */
  wipLimit: number;
  /** In-progress item untouched for this long is stalled. */
  stalledItemDays: number;
  /** Unowned ready work: age that matters even when no agent is idle. */
  unownedReadyMaxAgeDays: number;
  /** An open `prd` issue with no tasks planned from it after this long is stuck. */
  prdUnplannedDays: number;
  /** Claim older than this with no linked PR, while the agent is alive, is not progressing. */
  claimWithoutProgressMinutes: number;
  /** Used fraction of a budget at which burn risk fires when the budget has no warningFraction. */
  budgetWarnFraction: number;
  /** A blocked agent's wait (minutes) at which urgency saturates. */
  agentBlockedFullUrgencyMinutes: number;
  /** An item awaiting review for longer than this is aging. */
  reviewQueueHours: number;
  /** An open PR untouched for this long is stale. */
  prStaleDays: number;
  /** Rejections after which an item is in a rejection loop. */
  rejectionLoopCount: number;
  /** GraphQL budget remaining (fraction of the limit) below which rate-limit pressure fires. */
  rateLimitLowFraction: number;
  /** Fraction of its role's stale limit a claim holder may stay silent before `agent_stale_soon` fires. */
  agentStaleSoonFraction: number;
  /** Hours ahead within which a claim holder going stale or out of budget puts the claim at risk. */
  claimAtRiskHorizonHours: number;
  /** Fraction of the review SLA a wait may reach before `review_sla_forecast` warns (the breach is `review_queue_aging`). */
  reviewSlaForecastFraction: number;
  /** Share of a running sprint's scope added after it started that is scope creep. */
  scopeCreepFraction: number;
  /** Items added after the start below which growth is noise. */
  scopeCreepMinAdded: number;
  /** One holder's share of a milestone's open work above which it is a single point of failure. */
  singlePointShare: number;
  /** Open items in the milestone below which concentration means nothing. */
  singlePointMinOpenItems: number;
  /** A blocked chain of at least this many items whose only holder is one agent is a single point of failure. */
  singlePointChainItems: number;
  /** Share of a milestone's open items waiting on open blockers that counts as a blocked-chain risk factor. */
  releaseBlockedShare: number;
  /** Backlog items lacking priority / estimate / a home, or gone stale, at which the group is raised. */
  backlogGroupMinItems: number;
  /** An unscheduled backlog item untouched this long is stale. */
  backlogStaleDays: number;
  /** Fraction of the time to a milestone's due date after which a `release_unlikely` slip is certain (the decide-by point). */
  releaseDecideByFraction: number;
  /** Cap on per-item insights of one type (the rest are noise; the digest counts what it cuts). */
  maxInsightsPerType: number;
}

export const DEFAULT_INSIGHT_THRESHOLDS: InsightThresholds = {
  milestoneThroughputWindowDays: 14,
  milestoneAtRiskSlipDays: 3,
  milestoneFullImpactItems: 20,
  sprintBehindOnTrack: 0.1,
  sprintBehindAtRisk: 0.2,
  throughputRecentDays: 7,
  throughputBaselineDays: 21,
  throughputMinBaselinePerWeek: 3,
  throughputDropFraction: 0.5,
  cycleTimeWindowDays: 30,
  cycleTimeMinSamples: 5,
  cycleTimeP90Multiple: 2,
  cycleTimeMinAgeDays: 3,
  wipLimit: 5,
  stalledItemDays: 5,
  unownedReadyMaxAgeDays: 3,
  prdUnplannedDays: 2,
  claimWithoutProgressMinutes: 120,
  budgetWarnFraction: 0.8,
  agentBlockedFullUrgencyMinutes: 120,
  reviewQueueHours: 24,
  prStaleDays: 5,
  rejectionLoopCount: 2,
  rateLimitLowFraction: 0.2,
  agentStaleSoonFraction: 0.7,
  claimAtRiskHorizonHours: 24,
  reviewSlaForecastFraction: 0.75,
  scopeCreepFraction: 0.25,
  scopeCreepMinAdded: 3,
  singlePointShare: 0.6,
  singlePointMinOpenItems: 4,
  singlePointChainItems: 3,
  releaseBlockedShare: 0.2,
  backlogGroupMinItems: 5,
  backlogStaleDays: 30,
  releaseDecideByFraction: 0.5,
  maxInsightsPerType: 10,
};

export type InsightThresholdKey = keyof InsightThresholds;

/** How a threshold is bounded: its unit decides the ceiling. All are strictly positive. */
type ThresholdKind = "days" | "hours" | "minutes" | "fraction" | "count" | "multiple";

const KIND: Record<InsightThresholdKey, ThresholdKind> = {
  milestoneThroughputWindowDays: "days",
  milestoneAtRiskSlipDays: "days",
  milestoneFullImpactItems: "count",
  sprintBehindOnTrack: "fraction",
  sprintBehindAtRisk: "fraction",
  throughputRecentDays: "days",
  throughputBaselineDays: "days",
  throughputMinBaselinePerWeek: "count",
  throughputDropFraction: "fraction",
  cycleTimeWindowDays: "days",
  cycleTimeMinSamples: "count",
  cycleTimeP90Multiple: "multiple",
  cycleTimeMinAgeDays: "days",
  wipLimit: "count",
  stalledItemDays: "days",
  unownedReadyMaxAgeDays: "days",
  prdUnplannedDays: "days",
  claimWithoutProgressMinutes: "minutes",
  budgetWarnFraction: "fraction",
  agentBlockedFullUrgencyMinutes: "minutes",
  reviewQueueHours: "hours",
  prStaleDays: "days",
  rejectionLoopCount: "count",
  rateLimitLowFraction: "fraction",
  agentStaleSoonFraction: "fraction",
  claimAtRiskHorizonHours: "hours",
  reviewSlaForecastFraction: "fraction",
  scopeCreepFraction: "fraction",
  scopeCreepMinAdded: "count",
  singlePointShare: "fraction",
  singlePointMinOpenItems: "count",
  singlePointChainItems: "count",
  releaseBlockedShare: "fraction",
  backlogGroupMinItems: "count",
  backlogStaleDays: "days",
  releaseDecideByFraction: "fraction",
  maxInsightsPerType: "count",
};

const CEILING: Record<ThresholdKind, number> = {
  days: 3650,
  hours: 87_600,
  minutes: 5_256_000,
  fraction: 1,
  count: 10_000,
  multiple: 100,
};

function boundedNumber(kind: ThresholdKind): z.ZodNumber {
  return z.number().positive().max(CEILING[kind]);
}

export const INSIGHT_THRESHOLD_KEYS = Object.keys(
  DEFAULT_INSIGHT_THRESHOLDS
) as InsightThresholdKey[];

function shapeOf<T extends z.ZodType>(
  make: (kind: ThresholdKind) => T
): Record<InsightThresholdKey, T> {
  return Object.fromEntries(INSIGHT_THRESHOLD_KEYS.map((key) => [key, make(KIND[key])])) as Record<
    InsightThresholdKey,
    T
  >;
}

/** Team overrides: any subset of the thresholds, each a bounded positive number; an unknown key is refused. */
export const InsightThresholdOverridesSchema = z.strictObject(
  shapeOf((kind) => boundedNumber(kind).optional())
);
export type InsightThresholdOverrides = z.infer<typeof InsightThresholdOverridesSchema>;

/** A patch to the overrides: a number sets one, `null` drops its override (back to the default). */
export const InsightThresholdPatchSchema = z.strictObject(
  shapeOf((kind) => boundedNumber(kind).nullable().optional())
);
export type InsightThresholdPatch = z.infer<typeof InsightThresholdPatchSchema>;

/** The defaults with `overrides` applied. */
export function effectiveInsightThresholds(
  overrides: InsightThresholdOverrides | undefined
): InsightThresholds {
  return { ...DEFAULT_INSIGHT_THRESHOLDS, ...overrides };
}

/** The effective values and the keys the team has changed from the defaults. */
export interface InsightThresholdReport {
  effective: InsightThresholds;
  overridden: InsightThresholdKey[];
}

export function describeInsightThresholds(
  overrides: InsightThresholdOverrides | undefined
): InsightThresholdReport {
  const effective = effectiveInsightThresholds(overrides);
  return {
    effective,
    overridden: INSIGHT_THRESHOLD_KEYS.filter(
      (k) => effective[k] !== DEFAULT_INSIGHT_THRESHOLDS[k]
    ),
  };
}

/** `overrides` with `patch` applied per key; pure. */
export function patchInsightThresholds(
  overrides: InsightThresholdOverrides,
  patch: InsightThresholdPatch | undefined
): InsightThresholdOverrides {
  const next: Record<string, number> = { ...overrides };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined) continue;
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next as InsightThresholdOverrides;
}
