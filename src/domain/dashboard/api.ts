import type {
  Agent,
  AgentActivityEntry,
  BudgetStatus,
  WorkProduct,
} from "../agent-orchestration-types";
import type {
  AgentScorecardsBrief,
  AssignmentPlanBrief,
  AuditSummary,
  BacklogHealthBrief,
  BottlenecksBrief,
  CapacityBrief,
  CriticalPathBrief,
  ExecSummaryBrief,
  InflightEtasBrief,
  MilestoneHealth,
  PolicyVsActualBrief,
  PrdFunnelBrief,
  ReviewQueueBrief,
  SetupReadiness,
  StandupBrief,
  TrendsBrief,
} from "../briefs";
import type {
  BurndownChartBrief,
  CycleTimeChartBrief,
  FleetBudgetBrief,
  MilestoneHealthBrief,
  MilestoneItemsBrief,
  ReleaseReadinessBrief,
  SprintHealthBrief,
  SprintPlanPreviewBrief,
  StatusUpdateDraftBrief,
  SwarmAttentionBrief,
  VelocityChartBrief,
} from "../briefs/types";
import type { ListResult } from "../contract";
import type { InsightThresholdReport } from "../insights/thresholds";
import type {
  AttentionDigest,
  Insight,
  InsightAck,
  InsightRole,
  InsightSnooze,
} from "../insights/types";
import type { InsightsPolicy, OpsPolicyDocument, StalePolicy, WorkLoopPolicy } from "../policy";
import type { Issue, Milestone, Project, Sprint } from "../types";

/**
 * Wire types of the read-only dashboard JSON API (`/api/v1`, ADR-016).
 *
 * The dashboard UI imports this file with `import type` only, so it must stay
 * free of runtime code. Every list is a contract-v2 `ListResult`; walk it with
 * `pageInfo.nextCursor` -> `?cursor=`. Every response carries
 * `Cache-Control: no-store`.
 */

export const DASHBOARD_API_PREFIX = "/api/v1";

/** The brief names accepted by `GET /api/v1/briefs/{name}`. */
export const DASHBOARD_BRIEF_NAMES = [
  "sprint_health",
  "milestone_health",
  "release_readiness",
  "status_draft",
  "sprint_plan_preview",
  "swarm_attention",
  "fleet_budget",
  "exec_summary",
  "standup",
  "capacity",
  "assignment_plan",
  "agent_scorecards",
  "trends",
  "backlog_health",
  "prd_funnel",
  "critical_path",
  "bottlenecks",
  "inflight_etas",
  "policy_vs_actual",
  "velocity_chart",
  "burndown_chart",
  "cycle_time_chart",
] as const;
export type DashboardBriefName = (typeof DASHBOARD_BRIEF_NAMES)[number];

/** Response body of each brief endpoint. */
export interface DashboardBriefs {
  sprint_health: SprintHealthBrief;
  milestone_health: MilestoneHealthBrief;
  release_readiness: ReleaseReadinessBrief;
  status_draft: StatusUpdateDraftBrief;
  sprint_plan_preview: SprintPlanPreviewBrief;
  swarm_attention: SwarmAttentionBrief;
  fleet_budget: FleetBudgetBrief;
  exec_summary: ExecSummaryBrief;
  standup: StandupBrief;
  capacity: CapacityBrief;
  assignment_plan: AssignmentPlanBrief;
  agent_scorecards: AgentScorecardsBrief;
  trends: TrendsBrief;
  backlog_health: BacklogHealthBrief;
  prd_funnel: PrdFunnelBrief;
  critical_path: CriticalPathBrief;
  bottlenecks: BottlenecksBrief;
  inflight_etas: InflightEtasBrief;
  policy_vs_actual: PolicyVsActualBrief;
  velocity_chart: VelocityChartBrief;
  burndown_chart: BurndownChartBrief;
  cycle_time_chart: CycleTimeChartBrief;
}

/** `GET /api/v1/meta` — what this server is and which surfaces are on. */
export interface DashboardMeta {
  owner: string;
  repo: string;
  /** The server's default project (`PROJECT_ID`); null when unset. */
  projectId: string | null;
  version: string;
  roles: InsightRole[];
  /** Feature flag name -> enabled. Names mirror the env flags (`dashboard`, `sse`, `webhooks`, ...). */
  features: Record<string, boolean>;
  /** How callers of this API authenticate: a shared token, OAuth 2.1, or nothing. */
  authMode: "token" | "oauth" | "none";
  /** How a dashboard write is attributed in the audit log (`shared-token`, or the JWT `sub`). Absent with no authentication. */
  actor?: string;
}

/** `GET /api/v1/attention?role=` — the ranked, acknowledged-aware digest for one role. */
export interface DashboardAttention extends AttentionDigest {
  projectId: string;
  snapshot: { takenAt: string; truncated: boolean; truncationNotes: string[] };
  warnings: string[];
}

/** `GET /api/v1/insights` — every raised insight, strongest first. */
export type DashboardInsights = ListResult<Insight>;

/** `GET /api/v1/agents` — one row per registered agent with heartbeat, task and budget. */
export type DashboardAgents = ListResult<AgentActivityEntry>;

/** `GET /api/v1/agents/{id}` — the same document as the `agent_work` `get_my_state` action. */
export interface DashboardAgentState {
  agent: {
    id: string;
    name: string;
    role: Agent["role"];
    runtime: Agent["runtime"];
    status: Agent["status"];
    capabilities: string[];
    parentAgentId?: string;
  };
  task: {
    taskId: string;
    issueNumber: number;
    title: string;
    url?: string;
    issueState?: string;
    progress?: number;
    branch?: string;
  } | null;
  budget: BudgetStatus | null;
  heartbeat: {
    lastHeartbeat?: string;
    source?: string;
    ageMinutes?: number;
    staleAfterMinutes: number;
    isStale: boolean;
  };
  reworkFeedback?: { body: string; rejectedAt: string };
  /** Present while the held task awaits review: how long it has waited against the SLA. */
  review?: {
    submittedAt?: string;
    waitingMinutes?: number;
    slaMinutes: number;
    overSla: boolean;
    silentMinutes?: number;
    submitterSilent?: boolean;
  };
  caveats: string[];
}

/** `GET /api/v1/agents/{id}` — the agent's own state plus its delivery scorecard when a project is known. */
export interface DashboardAgentDetail extends DashboardAgentState {
  /** The agent's row in the project's scorecards; absent when no project is known or it has no activity in the window. */
  scorecard?: AgentScorecardsBrief["agents"][number];
}

/** `GET /api/v1/insights/{id}` — one raised insight, with what each role may do about it. */
export interface DashboardInsight {
  projectId: string;
  insight: Insight;
}

/** `GET /api/v1/tasks/{n}` — an issue as a work item: its state, who holds it and its submissions. */
export interface DashboardTask {
  task: {
    number: number;
    title: string;
    url: string;
    status: Issue["status"];
    labels: string[];
    assignees: string[];
    blockedBy: number[];
    blocking: number[];
    updatedAt: string;
  };
  /** When the task entered its board status; absent when no project is known or the board never stamped it. */
  statusEnteredAt?: string;
  /** The agent currently holding the task; null when nobody does. */
  claim: { agentId: string; name: string; status: string } | null;
  /** Newest first, at most the 10 latest. */
  workProducts: WorkProduct[];
  /**
   * Review verdicts recorded on the issue, newest first (at most 20). Only rejections are
   * recorded (with the reviewer's feedback); an approval leaves no verdict record beyond the
   * issue closing.
   */
  reviews: DashboardReviewVerdict[];
  caveats: string[];
}

/** One review verdict on a task, read from the rejection comment the reviewer's `reject` left on the issue. */
export interface DashboardReviewVerdict {
  verdict: "rejected";
  /** Reviewer name and agent id as recorded; absent when the comment does not carry them. */
  reviewer?: string;
  reviewerId?: string;
  feedback: string;
  at: string;
}

/** `GET /api/v1/milestones/{n}` — counts and dates, plus the delivery forecast when a project is known. */
export interface DashboardMilestone {
  metrics: {
    id: string;
    title: string;
    dueDate?: string;
    openIssues: number;
    closedIssues: number;
    totalIssues: number;
    completionPercentage: number;
    status: Milestone["status"];
    isOverdue: boolean;
    isAtRisk: boolean;
    /** Signed: negative once the due date has passed. */
    daysRemaining?: number;
    daysOverdue?: number;
  };
  health?: MilestoneHealth;
  /** Its items by state, blocked chains and scope change; absent when no project is known. */
  items?: MilestoneItemsBrief;
  caveats: string[];
}

/** `GET /api/v1/projects` — the repository's GitHub Projects (the ids `?projectId=` takes). */
export type DashboardProjects = ListResult<Project>;

/** `GET /api/v1/policy` — what the server may do and when it calls an agent stale. */
export interface DashboardPolicy {
  actions: { readOnly: boolean; deny: readonly string[]; source: string };
  stale: { insightsAndBriefs: StalePolicy; reclaim: { enabled: boolean; afterMinutes: number } };
  team: {
    source: string;
    updatedAt: OpsPolicyDocument["updatedAt"];
    workLoop: WorkLoopPolicy;
    insights: InsightsPolicy;
    /** Effective insight thresholds (defaults plus the team overrides) and which keys are overridden. */
    insightThresholds: InsightThresholdReport;
  };
  audit: { enabled: boolean };
  /** How long work may wait for a verdict before it breaches the review SLA. */
  review: { slaHours: number };
  /** Repositories a call may target: the configured one plus `GITHUB_REPO_ALLOWLIST` entries (`owner/repo` or `owner/*`). */
  repos: { configured: string; allowList: string[] };
}

/** `GET /api/v1/review-queue` — work waiting for a verdict, longest wait first (`limit`, at most 100). */
export type DashboardReviewQueue = ReviewQueueBrief;

/** One thing an agent did or reported, from the event store. */
export interface DashboardAgentActivityItem {
  id: string;
  time: string;
  /** `agent.heartbeat`, `agent.deregistered` or `mutation.completed`. */
  kind: string;
  /** What it acted on, e.g. `owner/repo#12`. */
  target?: string;
  /** For `mutation.completed`: the tool and action the agent ran. */
  tool?: string;
  action?: string;
  /** For `agent.heartbeat`: the progress it reported (0-100). */
  progress?: number;
}

/**
 * `GET /api/v1/agents/{id}/activity` — newest first. `limit` bounds the events examined per
 * page, so a page can be short (or empty) while `pageInfo.hasMore` is true: keep following
 * `nextCursor`.
 */
export type DashboardAgentActivity = ListResult<DashboardAgentActivityItem>;

/** `GET /api/v1/setup` — which platform capabilities work, from the doctor findings. */
export type DashboardSetup = SetupReadiness;

/** `GET /api/v1/audit/summary` — who did what, and what was refused or failed. */
export type DashboardAuditSummary = AuditSummary;

/** Body of `POST /attention/{id}/ack`. */
export interface DashboardAckRequest {
  role: InsightRole;
  /** Hours the ack hides the insight; default: the team policy's `insights.ackTtlHours`. */
  ttlHours?: number;
}

/** Body of `POST /attention/{id}/snooze`. */
export interface DashboardSnoozeRequest {
  role: InsightRole;
  /** ISO-8601 instant in the future. */
  until: string;
}

/** The response of the only dashboard writes: the stored ack/snooze, or whether an unsnooze removed one. */
export interface DashboardWriteResult<T> {
  ok: true;
  data: T;
  nextActions: Array<{
    tool: string;
    args: Record<string, unknown>;
    effect: string;
    reason: string;
  }>;
}
export type DashboardAckResult = DashboardWriteResult<{ ack: InsightAck }>;
export type DashboardSnoozeResult = DashboardWriteResult<{ snooze: InsightSnooze }>;
export type DashboardUnsnoozeResult = DashboardWriteResult<{ removed: boolean }>;

export type DashboardSprints = ListResult<Sprint>;

/** `GET /api/v1/sprints/current` — `sprint` is null when no sprint runs today. */
export interface DashboardCurrentSprint {
  sprint: Sprint | null;
}

export type DashboardMilestones = ListResult<Milestone>;

/** A CloudEvents 1.0 envelope as the event store records it. */
export interface DashboardCloudEvent {
  specversion: "1.0";
  id: string;
  source: string;
  type: string;
  time: string;
  subject: string;
  datacontenttype: "application/json";
  data: {
    resourceType: string;
    resourceId: string;
    action: string;
    resource: unknown;
    metadata?: Record<string, unknown>;
  };
}
export type DashboardEvents = ListResult<DashboardCloudEvent>;

/** One mutation-audit row. Tool arguments and result summaries are never exposed. */
export interface DashboardAuditEntry {
  ts: string;
  actor: string;
  tool: string;
  action: string;
  target: string;
  outcome: "success" | "error";
  durationMs: number;
  error?: string;
}
export type DashboardAudit = ListResult<DashboardAuditEntry>;

export type DoctorSeverity = "critical" | "warning" | "info";
export type DoctorAreaState = "pass" | "warn" | "fail" | "skipped";

/** `GET /api/v1/doctor` — the `system` `doctor` report. */
export interface DashboardDoctor {
  status: "ok" | "degraded" | "broken";
  checkedAt: string;
  checks: Record<string, DoctorAreaState>;
  findings: Array<{
    id: string;
    severity: DoctorSeverity;
    area: string;
    message: string;
    fix?: {
      reason: string;
      nextAction?: { tool: string; args: Record<string, unknown>; effect: string; reason: string };
      env?: { name: string; value?: string };
      command?: string;
    };
  }>;
}

/** Error body of every non-2xx response. */
export interface DashboardError {
  error: string;
  /** Present on a refusal: `PolicyDenied`, `INSIGHT_NOT_FOUND`, `INSIGHT_NOT_FOR_ROLE`, `INVALID_SNOOZE_UNTIL`. */
  code?: string;
}
