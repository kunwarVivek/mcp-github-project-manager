import type { NextAction } from "../contract/actions";
import type { SnapshotTruncation } from "../insights/snapshot";
import type { MergeBlocker } from "../pull-requests/mergeability";
import type { Bottlenecks, CriticalPath } from "./aggregations";
import type { BacklogHealth, PrdFunnel } from "./backlog";
import type { AssignmentPlan, Capacity } from "./capacity";
import type { BurndownChart, CycleTimeChart, VelocityChart } from "./charts";
import type { IssueRef } from "./common";
import type { ExecSummary } from "./exec-summary";
import type { FleetBudget, SwarmAttention } from "./fleet";
import type {
  BlockedByCause,
  MilestoneHealth,
  SprintBriefItem,
  SprintGroups,
  SprintHealth,
} from "./health";
import type { AuditSummary, SetupReadiness } from "./ops";
import type { ReleaseReadiness } from "./release-readiness";
import type { AgentScorecards } from "./scorecards";
import type { SprintPlanPreview } from "./sprint-plan";
import type { Standup } from "./standup";
import type { StatusUpdateDraft } from "./status-draft";
import type { Trends } from "./trends";

/**
 * What every brief carries: when it was made, how complete the underlying read
 * was, and what to do next. `complete:false` means a hard cap cut a collection;
 * the verdict is then a lower bound and `caveats` says which part is missing.
 */
export interface BriefEnvelope {
  generatedAt: string;
  projectId: string;
  snapshot: {
    takenAt: string;
    complete: boolean;
    truncation: SnapshotTruncation;
    graphqlCost: number;
  };
  caveats: string[];
  nextActions: NextAction[];
}

/** One task waiting for a verdict. */
export interface ReviewQueueItem {
  task: IssueRef;
  submitter?: string;
  submittedAt: string;
  waitMinutes: number;
  slaMinutes: number;
  overSla: boolean;
  /** Rejections recorded for this task so far. */
  reworkCount: number;
  /** True when `reworkCount` only covers the 10 most recent comments (a lower bound); false = the whole thread was counted. */
  approximate?: boolean;
  /** The open PR that carries the task, with what stands between it and a merge; absent when none links it. */
  pr?: { number: number; url: string; mergeable: boolean; blockers: MergeBlocker[] };
}

/** The review queue, longest wait first, bounded; `total` and `overSla` count the whole queue. */
export interface ReviewQueueBrief extends BriefEnvelope {
  slaHours: number;
  slaMinutes: number;
  total: number;
  overSla: number;
  items: ReviewQueueItem[];
}

/** One milestone's items by state and its blocked chains; lists are capped, counts are exact. */
export interface MilestoneItemsBrief extends BriefEnvelope {
  milestone: { number: number; title: string; dueOn?: string };
  counts: { open: number; closed: number; total: number };
  /** Open items, each in exactly one group. */
  groups: SprintGroups;
  /** The newest closed items. */
  closed: SprintBriefItem[];
  blockedByCause: BlockedByCause[];
  /** Size now against the earliest recorded day in the last 30; absent when history does not cover it. */
  scopeChange?: { sinceDay: string; was: number; now: number; added: number };
  /** A list was cut at its cap or the snapshot itself was capped. */
  truncated: boolean;
}

export interface MilestoneHealthBrief extends BriefEnvelope {
  /** One entry per judged milestone, worst first. */
  milestones: Array<MilestoneHealth & { nextActions: NextAction[] }>;
  /** Days of closed history the throughput was measured over. */
  windowDays: number;
}

export interface SprintHealthBrief extends BriefEnvelope {
  /** `health.goal` is the sprint's goal, read back from its project status update. */
  health: SprintHealth;
}

export interface ReleaseReadinessBrief extends BriefEnvelope {
  readiness: ReleaseReadiness;
}

/** What changed since the last posted project status update. */
export interface StatusDelta {
  /** The last posted update the comparison is against. */
  since: { postedAt: string; status: string | null };
  /** Present when the posted update carried a verdict and the suggested status differs from it. */
  statusChange?: { from: string; to: string };
  /** Issues closed after the last update was posted, newest first (capped; `shippedTotal` counts all). */
  shipped: IssueRef[];
  shippedTotal: number;
  /** Risks in this draft whose subject the last update did not name. */
  newRisks: string[];
  /** Risks the last update named that no longer hold. */
  resolvedRisks: string[];
  /** Open milestones whose due date passed after the last update was posted. */
  slipped: Array<{ title: string; dueOn: string; daysOverdue: number }>;
}

export interface StatusUpdateDraftBrief extends BriefEnvelope {
  draft: StatusUpdateDraft;
  /** Absent when no earlier status update was posted (the draft is then the first one). */
  delta?: StatusDelta;
  /** The component verdicts the suggested status was derived from. */
  components: Array<{ subject: string; verdict: string; rationale: string }>;
  /** Present when open past-due milestones hold no issues: they were left out of the verdict and need closing. */
  housekeeping?: { count: number; numbers: number[]; note: string };
}

export interface PlanExclusion {
  ref: string;
  reason: string;
}

export interface SprintPlanPreviewBrief extends BriefEnvelope {
  sprint?: { id: string; title: string };
  plan: SprintPlanPreview;
  /** Ranked ready work that did not make the plan, with the reason. */
  exclusions: PlanExclusion[];
  /** Ready-work candidates dropped before ranking, by reason. */
  notReady: { blocked: number; claimed: number; inReview: number };
  /** Items sized 1 because they carry no estimate/points. */
  unestimated: string[];
}

export interface SwarmAttentionBrief extends BriefEnvelope {
  swarm: SwarmAttention;
  /** Present when the registry could not be read; `swarm` is then empty, not "no agents". */
  registryError?: string;
}

export interface FleetBudgetBrief extends BriefEnvelope {
  fleet: FleetBudget;
}

export interface ExecSummaryBrief extends BriefEnvelope, ExecSummary {}

export interface StandupBrief extends BriefEnvelope, Standup {}

export interface CapacityBrief extends BriefEnvelope, Capacity {}

export interface AssignmentPlanBrief extends BriefEnvelope, AssignmentPlan {}

export interface AgentScorecardsBrief extends BriefEnvelope, AgentScorecards {}

export interface TrendsBrief extends BriefEnvelope, Trends {}

/** Committed against completed work per recent sprint (`GET /api/v1/charts/velocity`). */
export interface VelocityChartBrief extends BriefEnvelope, VelocityChart {}

/** Remaining work per day against the ideal line, scope changes marked (`GET /api/v1/charts/burndown`). */
export interface BurndownChartBrief extends BriefEnvelope {
  /** Absent when no sprint is running and none was asked for. */
  burndown?: BurndownChart;
}

/** Claimed-to-closed durations for the team or one agent (`GET /api/v1/charts/cycle-time`). */
export interface CycleTimeChartBrief extends BriefEnvelope, CycleTimeChart {}

export interface BacklogHealthBrief extends BriefEnvelope, BacklogHealth {}

export interface PrdFunnelBrief extends BriefEnvelope, PrdFunnel {}

export interface CriticalPathBrief extends BriefEnvelope, CriticalPath {}

export interface BottlenecksBrief extends BriefEnvelope, Bottlenecks {}

export interface SetupReadinessBrief extends BriefEnvelope, SetupReadiness {}

export interface AuditSummaryBrief extends BriefEnvelope, AuditSummary {}
