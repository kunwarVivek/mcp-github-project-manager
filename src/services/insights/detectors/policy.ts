import type { InsightBands } from "../../../domain/insights/scoring";
import { DEFAULT_INSIGHT_BANDS } from "../../../domain/insights/scoring";
import type { ProjectSnapshot } from "../../../domain/insights/snapshot";
import type {
  InsightThresholdOverrides,
  InsightThresholds,
} from "../../../domain/insights/thresholds";
import { DEFAULT_INSIGHT_THRESHOLDS } from "../../../domain/insights/thresholds";
import type { Insight } from "../../../domain/insights/types";
import type { StalePolicy } from "../../../domain/policy";
import { DEFAULT_INSIGHTS_POLICY, DEFAULT_STALE_POLICY } from "../../../domain/policy";

/** What a detector is judged against: staleness (domain/policy), thresholds and severity bands. */
export interface InsightPolicy {
  stale: StalePolicy;
  thresholds: InsightThresholds;
  bands: InsightBands;
  /** Hours an acknowledgement hides an insight when the caller names no ttl (team policy `insights.ackTtlHours`). */
  ackTtlHours: number;
}

export const DEFAULT_INSIGHT_POLICY: InsightPolicy = {
  stale: DEFAULT_STALE_POLICY,
  thresholds: DEFAULT_INSIGHT_THRESHOLDS,
  bands: DEFAULT_INSIGHT_BANDS,
  ackTtlHours: DEFAULT_INSIGHTS_POLICY.ackTtlHours,
};

export function resolveInsightPolicy(
  overrides: {
    stale?: StalePolicy;
    thresholds?: InsightThresholdOverrides;
    bands?: InsightBands;
    ackTtlHours?: number;
  } = {}
): InsightPolicy {
  return {
    stale: overrides.stale ?? DEFAULT_STALE_POLICY,
    thresholds: { ...DEFAULT_INSIGHT_THRESHOLDS, ...overrides.thresholds },
    bands: overrides.bands ?? DEFAULT_INSIGHT_BANDS,
    ackTtlHours: overrides.ackTtlHours ?? DEFAULT_INSIGHTS_POLICY.ackTtlHours,
  };
}

/** Pure: one snapshot in, insights out. Detectors never read GitHub and never act. */
export type Detector = (snapshot: ProjectSnapshot, policy: InsightPolicy, now: Date) => Insight[];
