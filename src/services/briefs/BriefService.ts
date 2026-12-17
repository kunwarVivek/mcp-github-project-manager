import type { SprintBurndownResult, SprintVelocityResult } from "../../domain/analytics-types";
import type {
  AgentScorecardsBrief,
  AssignmentPlanBrief,
  BacklogHealthBrief,
  BottlenecksBrief,
  BurndownChartBrief,
  CapacityBrief,
  CriticalPathBrief,
  CycleTimeChartBrief,
  ExecSummaryBrief,
  FleetBudgetBrief,
  InflightEtasBrief,
  MilestoneHealthBrief,
  MilestoneItemsBrief,
  PolicyVsActualBrief,
  PrdFunnelBrief,
  ReleaseReadinessBrief,
  ReviewQueueBrief,
  SprintHealthBrief,
  SprintLoad,
  SprintPlanPreviewBrief,
  StandupBrief,
  StatusUpdateDraftBrief,
  SwarmAttentionBrief,
  TrendsBrief,
  VelocityChartBrief,
} from "../../domain/briefs";
import type { ListView } from "../../domain/contract/list-result";
import {
  DEFAULT_INSIGHT_THRESHOLDS,
  describeInsightThresholds,
} from "../../domain/insights/thresholds";
import { DEFAULT_STALE_POLICY } from "../../domain/policy";
import { agentScorecardsBrief } from "./agent-scorecards";
import { assignmentPlanBrief } from "./assignment-plan";
import { backlogHealth } from "./backlog-health";
import { bottlenecksBrief } from "./bottlenecks";
import { capacityBrief } from "./capacity";
import {
  burndownChartBrief,
  cycleTimeChartBrief,
  sprintBurndownReport,
  sprintVelocityReport,
  velocityChartBrief,
} from "./charts";
import { criticalPathBrief } from "./critical-path";
import { execSummary } from "./exec-summary";
import { fleetBudget } from "./fleet-budget";
import { inflightEtasBrief } from "./inflight-etas";
import { milestoneHealth } from "./milestone-health";
import { milestoneItemsBrief } from "./milestone-items";
import { policyVsActualBrief } from "./policy-vs-actual";
import { prdFunnel } from "./prd-funnel";
import { releaseReadiness } from "./release-readiness";
import { reviewQueueBrief } from "./review-queue";
import { sprintHealth } from "./sprint-health";
import { type SprintLoadInput, sprintLoad } from "./sprint-load";
import { sprintPlanPreview } from "./sprint-plan";
import { standup } from "./standup";
import { statusUpdateDraft } from "./status-draft";
import { swarmAttention } from "./swarm-attention-brief";
import { trendsBrief } from "./trends";
import type { BriefDeps, BriefServiceOptions } from "./types";

export const DEFAULT_THROUGHPUT_WINDOW_DAYS = 14;

/** The options a brief module takes after `(deps, projectId)`. */
type BriefArgs<F extends (deps: BriefDeps, projectId: string, ...rest: never[]) => unknown> =
  Parameters<F> extends [unknown, unknown, ...infer Rest] ? Rest : never;

/**
 * Role briefs: read-only judgements built from one bounded project snapshot.
 * Every brief states when it was made and whether the snapshot was complete, and
 * recommends the exact next call. Nothing here writes: `nextActions` are advice.
 *
 * A thin facade: each brief lives in its own module beside this file and takes the
 * resolved `BriefDeps`, so a new brief adds a module and one delegating method here.
 */
export class BriefService {
  private readonly deps: BriefDeps;

  constructor(options: BriefServiceOptions) {
    this.deps = {
      snapshots: options.snapshots,
      stalePolicy: options.stalePolicy ?? (() => DEFAULT_STALE_POLICY),
      reviewSlaHours: options.reviewSlaHours ?? (() => DEFAULT_INSIGHT_THRESHOLDS.reviewQueueHours),
      thresholds: options.thresholds ?? (() => describeInsightThresholds(undefined)),
      lastStatusUpdate: options.lastStatusUpdate,
      clock: options.now ?? (() => new Date()),
      windowDays: options.throughputWindowDays ?? DEFAULT_THROUGHPUT_WINDOW_DAYS,
      sprintGoal: options.sprintGoal,
      history: options.history,
      insights: options.insights,
      assignment: options.assignment,
      releases: options.releases,
    };
  }

  /** Per-milestone forecast against its due date; no `milestone` judges every open one. */
  milestoneHealth(projectId: string, milestone?: number | string): Promise<MilestoneHealthBrief> {
    return milestoneHealth(this.deps, projectId, milestone);
  }

  /** Work waiting for a verdict, longest wait first, with rework counts and PR state. */
  reviewQueue(projectId: string, options: { limit?: number } = {}): Promise<ReviewQueueBrief> {
    return reviewQueueBrief(this.deps, projectId, options);
  }

  /** One milestone's items by state, its blocked chains and its scope change. */
  milestoneItems(projectId: string, milestone: number): Promise<MilestoneItemsBrief> {
    return milestoneItemsBrief(this.deps, projectId, milestone);
  }

  /** Burndown verdict for `sprintId`, or the iteration running now. */
  sprintHealth(projectId: string, sprintId?: string): Promise<SprintHealthBrief> {
    return sprintHealth(this.deps, projectId, sprintId);
  }

  /** Is the milestone shippable? No `milestone` judges the nearest-due open one. */
  releaseReadiness(projectId: string, milestone?: number | string): Promise<ReleaseReadinessBrief> {
    return releaseReadiness(this.deps, projectId, milestone);
  }

  /** A status update body drafted from milestone and sprint health. */
  statusUpdateDraft(projectId: string): Promise<StatusUpdateDraftBrief> {
    return statusUpdateDraft(this.deps, projectId);
  }

  /** Fits ranked ready work into `capacity` (default: recent average velocity). Read-only. */
  sprintPlanPreview(
    projectId: string,
    options: { capacity?: number; sprintId?: string } = {}
  ): Promise<SprintPlanPreviewBrief> {
    return sprintPlanPreview(this.deps, projectId, options);
  }

  /**
   * Load committed to a sprint against its capacity (the caller's, else average velocity);
   * `moved` are issues or items just moved in.
   */
  sprintLoad(
    projectId: string,
    sprintId: string,
    moved: SprintLoadInput = {}
  ): Promise<SprintLoad> {
    return sprintLoad(this.deps, projectId, sprintId, moved);
  }

  /** Which agents need a decision, one row per agent, grouped by reason. */
  swarmAttention(
    projectId: string,
    page?: { limit: number; cursor?: string; view?: ListView }
  ): Promise<SwarmAttentionBrief> {
    return swarmAttention(this.deps, projectId, page);
  }

  /** Token burn rolled up to budget owners (root ancestors), most urgent first. */
  fleetBudget(projectId: string): Promise<FleetBudgetBrief> {
    return fleetBudget(this.deps, projectId);
  }

  /** One verdict on the nearest-due release, what it costs, and the decisions waiting on an exec. */
  execSummary(projectId: string): Promise<ExecSummaryBrief> {
    return execSummary(this.deps, projectId);
  }

  /** What changed since the previous recorded day. */
  standup(projectId: string): Promise<StandupBrief> {
    return standup(this.deps, projectId);
  }

  /** Unprioritized, unestimated, stale and orphaned backlog work. */
  backlogHealth(projectId: string): Promise<BacklogHealthBrief> {
    return backlogHealth(this.deps, projectId);
  }

  /** Each open PRD's stage from drafted to done. */
  prdFunnel(projectId: string): Promise<PrdFunnelBrief> {
    return prdFunnel(this.deps, projectId);
  }

  /** Ready work (demand) against idle agents (supply). */
  capacity(projectId: string, ...rest: BriefArgs<typeof capacityBrief>): Promise<CapacityBrief> {
    return capacityBrief(this.deps, projectId, ...rest);
  }

  /** A dry-run of who would get which work, and what a rebalance would move. */
  assignmentPlan(
    projectId: string,
    ...rest: BriefArgs<typeof assignmentPlanBrief>
  ): Promise<AssignmentPlanBrief> {
    return assignmentPlanBrief(this.deps, projectId, ...rest);
  }

  /** Per-agent delivery, rework and cost. */
  agentScorecards(
    projectId: string,
    ...rest: BriefArgs<typeof agentScorecardsBrief>
  ): Promise<AgentScorecardsBrief> {
    return agentScorecardsBrief(this.deps, projectId, ...rest);
  }

  /** Daily series and week-over-week deltas from recorded history. */
  trends(projectId: string, ...rest: BriefArgs<typeof trendsBrief>): Promise<TrendsBrief> {
    return trendsBrief(this.deps, projectId, ...rest);
  }

  /** The longest chain of blocked work. */
  criticalPath(
    projectId: string,
    ...rest: BriefArgs<typeof criticalPathBrief>
  ): Promise<CriticalPathBrief> {
    return criticalPathBrief(this.deps, projectId, ...rest);
  }

  /** Time in each stage and where work waits longest. */
  bottlenecks(
    projectId: string,
    ...rest: BriefArgs<typeof bottlenecksBrief>
  ): Promise<BottlenecksBrief> {
    return bottlenecksBrief(this.deps, projectId, ...rest);
  }

  /** Expected finish of each in-flight item from the cycle time of recently closed work. */
  inflightEtas(
    projectId: string,
    ...rest: BriefArgs<typeof inflightEtasBrief>
  ): Promise<InflightEtasBrief> {
    return inflightEtasBrief(this.deps, projectId, ...rest);
  }

  /** The team's limits (WIP, stale, review SLA, ...) against what is measured now. */
  policyVsActual(
    projectId: string,
    ...rest: BriefArgs<typeof policyVsActualBrief>
  ): Promise<PolicyVsActualBrief> {
    return policyVsActualBrief(this.deps, projectId, ...rest);
  }

  /** Committed against completed work of the last sprints. */
  velocityChart(
    projectId: string,
    ...rest: BriefArgs<typeof velocityChartBrief>
  ): Promise<VelocityChartBrief> {
    return velocityChartBrief(this.deps, projectId, ...rest);
  }

  /** Remaining work per day against the ideal line, with scope changes. */
  burndownChart(
    projectId: string,
    ...rest: BriefArgs<typeof burndownChartBrief>
  ): Promise<BurndownChartBrief> {
    return burndownChartBrief(this.deps, projectId, ...rest);
  }

  /** The cycle-time distribution of the team or one agent. */
  cycleTimeChart(
    projectId: string,
    ...rest: BriefArgs<typeof cycleTimeChartBrief>
  ): Promise<CycleTimeChartBrief> {
    return cycleTimeChartBrief(this.deps, projectId, ...rest);
  }

  /** `analytics.sprint_velocity`: the velocity chart as a report with item and point totals. */
  sprintVelocityReport(
    projectId: string,
    ...rest: BriefArgs<typeof sprintVelocityReport>
  ): Promise<SprintVelocityResult> {
    return sprintVelocityReport(this.deps, projectId, ...rest);
  }

  /** `analytics.sprint_burndown`: the burndown chart as a report against today's scope. */
  sprintBurndownReport(
    projectId: string,
    ...rest: BriefArgs<typeof sprintBurndownReport>
  ): Promise<SprintBurndownResult> {
    return sprintBurndownReport(this.deps, projectId, ...rest);
  }
}
