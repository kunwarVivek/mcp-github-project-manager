import type { InsightBands } from "../../../domain/insights/scoring";
import { DEFAULT_INSIGHT_BANDS } from "../../../domain/insights/scoring";
import type { ProjectSnapshot } from "../../../domain/insights/snapshot";
import type { Insight } from "../../../domain/insights/types";
import type { StalePolicy } from "../../../domain/policy";
import { DEFAULT_STALE_POLICY } from "../../../domain/policy";

/**
 * Every tunable number the detectors use. Detectors read these and nothing else:
 * no literal thresholds in detector bodies. Units are in the field names.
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
  maxInsightsPerType: 10,
};

/** What a detector is judged against: staleness (domain/policy), thresholds and severity bands. */
export interface InsightPolicy {
  stale: StalePolicy;
  thresholds: InsightThresholds;
  bands: InsightBands;
}

export const DEFAULT_INSIGHT_POLICY: InsightPolicy = {
  stale: DEFAULT_STALE_POLICY,
  thresholds: DEFAULT_INSIGHT_THRESHOLDS,
  bands: DEFAULT_INSIGHT_BANDS,
};

export function resolveInsightPolicy(
  overrides: {
    stale?: StalePolicy;
    thresholds?: Partial<InsightThresholds>;
    bands?: InsightBands;
  } = {}
): InsightPolicy {
  return {
    stale: overrides.stale ?? DEFAULT_STALE_POLICY,
    thresholds: { ...DEFAULT_INSIGHT_THRESHOLDS, ...overrides.thresholds },
    bands: overrides.bands ?? DEFAULT_INSIGHT_BANDS,
  };
}

/** Pure: one snapshot in, insights out. Detectors never read GitHub and never act. */
export type Detector = (snapshot: ProjectSnapshot, policy: InsightPolicy, now: Date) => Insight[];
