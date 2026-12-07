import type { Agent, AgentActivityEntry, BudgetStatus } from "../agent-orchestration-types";
import type {
  FleetBudgetBrief,
  MilestoneHealthBrief,
  ReleaseReadinessBrief,
  SprintHealthBrief,
  SprintPlanPreviewBrief,
  StatusUpdateDraftBrief,
  SwarmAttentionBrief,
} from "../briefs/types";
import type { ListResult } from "../contract";
import type { AttentionDigest, Insight, InsightRole } from "../insights/types";
import type { Milestone, Sprint } from "../types";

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
}

/** `GET /api/v1/meta` — what this server is and which surfaces are on. */
export interface DashboardMeta {
  owner: string;
  repo: string;
  /** The server's default project (`INSIGHT_PROJECT_ID`); null when unset. */
  projectId: string | null;
  version: string;
  roles: InsightRole[];
  /** Feature flag name -> enabled. Names mirror the env flags (`dashboard`, `sse`, `webhooks`, ...). */
  features: Record<string, boolean>;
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
  caveats: string[];
}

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
}
