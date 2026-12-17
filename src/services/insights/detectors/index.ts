import type { ProjectSnapshot } from "../../../domain/insights/snapshot";
import type { Insight, InsightType } from "../../../domain/insights/types";
import {
  detectAgentBlocked,
  detectAgentStale,
  detectBudgetBurnRisk,
  detectBudgetExhausted,
  detectClaimWithoutProgress,
} from "./agent-health";
import {
  detectBacklogOrphaned,
  detectBacklogStale,
  detectBacklogUnestimated,
  detectBacklogUnprioritized,
} from "./backlog";
import {
  detectCycleTimeOutlier,
  detectMilestoneAtRisk,
  detectSprintOffTrack,
  detectThroughputDrop,
  detectWipOverload,
} from "./delivery-risk";
import {
  detectBlockedChain,
  detectDependencyCycle,
  detectPrdUnplanned,
  detectStalledItem,
  detectUnownedReadyWork,
} from "./flow-blockers";
import { detectRateLimitPressure, detectRegistryDrift, detectUnpaidDebitPending } from "./platform";
import type { Detector, InsightPolicy } from "./policy";
import { detectPrMergedUnsettled } from "./pr-merged-unsettled";
import {
  detectAgentStaleSoon,
  detectClaimAtRisk,
  detectReleaseUnlikely,
  detectReviewSlaForecast,
  detectScopeCreep,
  detectSinglePointOfFailure,
} from "./preventive";
import {
  detectPrCiRed,
  detectPrStale,
  detectRejectionLoop,
  detectReviewPending,
  detectReviewQueueAging,
  detectReviewSubmitterSilent,
  detectWorkProductFailing,
} from "./review-quality";

export { blockedByEdges } from "./flow-blockers";
export * from "./policy";

/** One detector per insight type; the `Record` makes a missing detector a compile error. */
export const DETECTORS: Record<InsightType, Detector> = {
  milestone_at_risk: detectMilestoneAtRisk,
  sprint_off_track: detectSprintOffTrack,
  throughput_drop: detectThroughputDrop,
  cycle_time_outlier: detectCycleTimeOutlier,
  wip_overload: detectWipOverload,
  blocked_chain: detectBlockedChain,
  stalled_item: detectStalledItem,
  unowned_ready_work: detectUnownedReadyWork,
  prd_unplanned: detectPrdUnplanned,
  dependency_cycle: detectDependencyCycle,
  agent_stale: detectAgentStale,
  claim_without_progress: detectClaimWithoutProgress,
  budget_burn_risk: detectBudgetBurnRisk,
  budget_exhausted: detectBudgetExhausted,
  agent_blocked: detectAgentBlocked,
  review_pending: detectReviewPending,
  review_queue_aging: detectReviewQueueAging,
  review_submitter_silent: detectReviewSubmitterSilent,
  pr_merged_unsettled: detectPrMergedUnsettled,
  pr_ci_red: detectPrCiRed,
  pr_stale: detectPrStale,
  work_product_failing: detectWorkProductFailing,
  rejection_loop: detectRejectionLoop,
  rate_limit_pressure: detectRateLimitPressure,
  registry_drift: detectRegistryDrift,
  unpaid_debit_pending: detectUnpaidDebitPending,
  agent_stale_soon: detectAgentStaleSoon,
  claim_at_risk: detectClaimAtRisk,
  review_sla_forecast: detectReviewSlaForecast,
  release_unlikely: detectReleaseUnlikely,
  scope_creep: detectScopeCreep,
  single_point_of_failure: detectSinglePointOfFailure,
  backlog_unprioritized: detectBacklogUnprioritized,
  backlog_unestimated: detectBacklogUnestimated,
  backlog_stale: detectBacklogStale,
  backlog_orphaned: detectBacklogOrphaned,
};

export interface DetectorFailure {
  type: InsightType;
  error: string;
}

export interface DetectorRun {
  insights: Insight[];
  /** A throwing detector costs its own insights, never the whole digest; it is reported here. */
  failures: DetectorFailure[];
}

/** Runs the detectors (all, or only `types`) on one snapshot. */
export function runDetectors(
  snapshot: ProjectSnapshot,
  policy: InsightPolicy,
  now: Date,
  types?: readonly InsightType[]
): DetectorRun {
  const insights: Insight[] = [];
  const failures: DetectorFailure[] = [];
  const selected = (Object.keys(DETECTORS) as InsightType[]).filter(
    (t) => types === undefined || types.includes(t)
  );
  for (const type of selected) {
    try {
      insights.push(...DETECTORS[type](snapshot, policy, now));
    } catch (error) {
      failures.push({ type, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { insights, failures };
}
