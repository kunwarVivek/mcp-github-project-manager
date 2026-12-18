import { makeListResult } from "../../domain/contract";
import type { ActionOutcome } from "../../domain/contract/actions";
import type {
  DashboardAckRequest,
  DashboardAckResult,
  DashboardAgentActivity,
  DashboardAgentActivityItem,
  DashboardAgentDetail,
  DashboardAgents,
  DashboardAttention,
  DashboardAudit,
  DashboardAuditSummary,
  DashboardBriefName,
  DashboardBriefs,
  DashboardCurrentSprint,
  DashboardDoctor,
  DashboardEvents,
  DashboardInsight,
  DashboardInsights,
  DashboardMeta,
  DashboardMilestone,
  DashboardMilestones,
  DashboardPolicy,
  DashboardProjects,
  DashboardReviewQueue,
  DashboardReviewVerdict,
  DashboardSetup,
  DashboardSnoozeRequest,
  DashboardSnoozeResult,
  DashboardSprints,
  DashboardTask,
  DashboardUnsnoozeResult,
} from "../../domain/dashboard/api";
import { ValidationError } from "../../domain/errors";
import {
  type InsightRole,
  InsightRoleSchema,
  type InsightSeverity,
  type InsightType,
} from "../../domain/insights/types";
import { type ActionPolicy, actionDenialReason, type OpsPolicyDocument } from "../../domain/policy";
import { PROJECT_NOT_ALLOWED_CODE } from "../../domain/repo-ref";
import { ResourceNotFoundError } from "../../domain/resource-types";
import type { AgentQueryService } from "../../services/agent/AgentQueryService";
import type { BriefService } from "../../services/briefs/BriefService";
import type { SnapshotSource } from "../../services/briefs/types";
import type { IssueService } from "../../services/IssueService";
import type { InsightService } from "../../services/insights/InsightService";
import type { MilestoneService } from "../../services/MilestoneService";
import type { AuditSummaryService } from "../../services/ops/AuditSummaryService";
import type { DoctorService } from "../../services/ops/DoctorService";
import { describePolicy } from "../../services/ops/policy-report";
import type { SetupReadinessService } from "../../services/ops/SetupReadinessService";
import type { ProjectStatusService } from "../../services/ProjectStatusService";
import type { SprintPlanningService } from "../../services/SprintPlanningService";
import { toCloudEvent } from "../events/EventEnvelope";
import type { EventStore } from "../events/EventStore";
import { ProjectNotAllowedError, type ProjectScopeGuard } from "../github/ProjectScopeGuard";
import type { AuthDescription } from "../http/auth/describeAuth";
import { redactSecretPatterns } from "../logger/redaction";
import type { MutationAuditLog } from "../observability/MutationAuditLog";

/** What a dashboard read needs from the server. Services are functions: some are rebuilt when the credential identity changes. */
export interface DashboardApiDeps {
  config: {
    owner: string;
    repo: string;
    /** The server's default project (`PROJECT_ID`); empty when unset. */
    defaultProjectId: string;
    version: string;
    features: Record<string, boolean>;
  };
  /** How inbound callers authenticate, read per request (credentials can rotate). */
  auth(): AuthDescription;
  /** The operator's permission policy (`MCP_READ_ONLY` / `MCP_DENY_ACTIONS`) that dashboard writes obey like tool calls. */
  actionPolicy(): ActionPolicy;
  /** Repositories besides the configured one a call may target (`GITHUB_REPO_ALLOWLIST`), read per request. */
  repoAllowList(): readonly string[];
  /** The memoized project snapshot the briefs read. */
  snapshots(): SnapshotSource;
  /** Whether the stale-agent reclaim sweep runs; shown in the policy report. */
  reclaimEnabled(): boolean;
  opsPolicy(): { get(): Promise<OpsPolicyDocument> };
  briefs(): Pick<
    BriefService,
    | "sprintHealth"
    | "milestoneHealth"
    | "milestoneItems"
    | "reviewQueue"
    | "releaseReadiness"
    | "statusUpdateDraft"
    | "sprintPlanPreview"
    | "swarmAttention"
    | "fleetBudget"
    | "execSummary"
    | "standup"
    | "capacity"
    | "assignmentPlan"
    | "agentScorecards"
    | "trends"
    | "backlogHealth"
    | "prdFunnel"
    | "criticalPath"
    | "bottlenecks"
    | "inflightEtas"
    | "policyVsActual"
    | "velocityChart"
    | "burndownChart"
    | "cycleTimeChart"
  >;
  insights(): Pick<
    InsightService,
    "list" | "listAll" | "listAllPage" | "ack" | "snooze" | "unsnooze"
  >;
  agents(): Pick<
    AgentQueryService,
    "activityPage" | "getAgentState" | "listAgentsPage" | "listWorkProductsPage"
  >;
  issues(): Pick<IssueService, "getIssue" | "listIssueCommentsPage">;
  projects(): Pick<ProjectStatusService, "listProjectsPage">;
  /** The project fence (GITHUB_OWNER and the owners of GITHUB_REPO_ALLOWLIST). */
  projectScope(): Pick<ProjectScopeGuard, "assertProject" | "filterProjects">;
  sprints(): Pick<SprintPlanningService, "listSprintsPage" | "getCurrentSprint">;
  milestones(): Pick<MilestoneService, "listMilestonesPage" | "getMilestoneMetrics">;
  events(): Pick<EventStore, "getEventsPage">;
  audit(): Pick<MutationAuditLog, "enabled" | "queryPage" | "trackMutation">;
  auditSummary(): Pick<AuditSummaryService, "summarize">;
  setup(): Pick<SetupReadinessService, "evaluate">;
  doctor(): Pick<DoctorService, "run">;
}

export interface PageParams {
  limit: number;
  cursor?: string;
}

/** Thrown when a named thing does not exist; the route answers 404. */
export class DashboardNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DashboardNotFoundError";
  }
}

/** Thrown when an optional capability is switched off on this server; the route answers 503. */
export class DashboardUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DashboardUnavailableError";
  }
}

/** Thrown when the permission policy refuses a dashboard write; the route answers 403 `PolicyDenied`. */
export class DashboardPolicyDeniedError extends Error {
  readonly code = "PolicyDenied";
  constructor(message: string) {
    super(message);
    this.name = "DashboardPolicyDeniedError";
  }
}

/** Thrown when a project belongs to an owner the server does not allow; the route answers 403 `PROJECT_NOT_ALLOWED`. */
export class DashboardProjectNotAllowedError extends Error {
  readonly code = PROJECT_NOT_ALLOWED_CODE;
  constructor(message: string) {
    super(message);
    this.name = "DashboardProjectNotAllowedError";
  }
}

/** Thrown when a write is well-formed but the service refuses it; `code` is the service's stable code. */
export class DashboardRefusedError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: 400 | 404
  ) {
    super(message);
    this.name = "DashboardRefusedError";
  }
}

/** Page size and bound for scans a single-resource read makes (agents holding a task). */
const SCAN_PAGE = 100;
const MAX_SCAN_PAGES = 5;
const TASK_WORK_PRODUCTS = 10;
const MAX_COMMENT_PAGES = 5;
const MAX_REVIEWS = 20;
const MAX_ACTIVITY_SCANS = 5;
/** Heading of the comment `reject_task` leaves on the issue; the only record of a verdict. */
const REJECTION_HEADING = "## Agent Work Rejected";

/** The audited actions of the dashboard's writes: they are the `insights` tool's own actions. */
const WRITE_TOOL = "insights";

/** What a client sent as options to a brief; each brief reads the ones it takes. */
export interface BriefOptions {
  sprintId?: string;
  milestone?: number | string;
  capacity?: number;
  days?: number;
  agentIds?: string[];
  /** One agent (cycle-time chart). */
  agentId?: string;
  /** How many recent sprints (velocity chart). */
  lastN?: number;
}

/** `GET /attention` filters beyond role. */
export interface AttentionFilters {
  limit?: number;
  cursor?: string;
  minSeverity?: InsightSeverity;
  types?: InsightType[];
  agentId?: string;
}

/**
 * The read model behind `/api/v1`. It composes the services the MCP tools already use; no
 * business rule lives here. Everything is a read except ack, snooze and unsnooze of an insight
 * (ADR-019): those go through the same service and permission policy as the `insights` tool
 * and are audited under the viewer.
 */
export class DashboardApi {
  constructor(private readonly deps: DashboardApiDeps) {}

  /**
   * The explicit project, else the server default; throws a 400-class error naming the env var,
   * and `DashboardProjectNotAllowedError` when the project belongs to a foreign owner.
   */
  async resolveProjectId(requested: string | undefined): Promise<string> {
    const projectId = requested || this.deps.config.defaultProjectId;
    if (!projectId) {
      throw new ValidationError(
        "projectId is required: pass ?projectId=<GitHub Project node id>, or set PROJECT_ID on the server."
      );
    }
    await this.assertProjectAllowed(projectId);
    return projectId;
  }

  /** Like {@link resolveProjectId}, but undefined when neither is set: for reads that only enrich. */
  async tryResolveProjectId(requested: string | undefined): Promise<string | undefined> {
    const projectId = requested || this.deps.config.defaultProjectId || undefined;
    if (projectId !== undefined) await this.assertProjectAllowed(projectId);
    return projectId;
  }

  /** @throws DashboardProjectNotAllowedError when the project is owned by a foreign owner */
  async assertProjectAllowed(projectId: string): Promise<void> {
    try {
      await this.deps.projectScope().assertProject(projectId);
    } catch (error) {
      if (error instanceof ProjectNotAllowedError) {
        throw new DashboardProjectNotAllowedError(`${error.message} ${error.hint}`);
      }
      throw error;
    }
  }

  meta(): DashboardMeta {
    const { owner, repo, defaultProjectId, version, features } = this.deps.config;
    const { authMode, actor } = this.deps.auth();
    return {
      owner,
      repo,
      projectId: defaultProjectId || null,
      version,
      roles: [...InsightRoleSchema.options],
      features: { ...features },
      authMode,
      ...(actor === undefined ? {} : { actor }),
    };
  }

  attention(
    projectId: string,
    role: InsightRole,
    filters: AttentionFilters = {}
  ): Promise<DashboardAttention> {
    return this.deps.insights().list({ projectId, role, ...filters });
  }

  async insight(projectId: string, insightId: string): Promise<DashboardInsight> {
    const insight = (await this.deps.insights().listAll(projectId)).find((i) => i.id === insightId);
    if (!insight) {
      throw new DashboardNotFoundError(
        `Insight not found: ${insightId} (it may be resolved already)`
      );
    }
    return { projectId, insight };
  }

  insights(projectId: string, page: PageParams): Promise<DashboardInsights> {
    return this.deps.insights().listAllPage(projectId, page);
  }

  brief<N extends DashboardBriefName>(
    name: N,
    projectId: string,
    options: BriefOptions
  ): Promise<DashboardBriefs[N]> {
    const briefs = this.deps.briefs();
    const run = async (): Promise<DashboardBriefs[DashboardBriefName]> => {
      switch (name) {
        case "sprint_health":
          return briefs.sprintHealth(projectId, options.sprintId);
        case "milestone_health":
          return briefs.milestoneHealth(projectId, options.milestone);
        case "release_readiness":
          return briefs.releaseReadiness(projectId, options.milestone);
        case "status_draft":
          return briefs.statusUpdateDraft(projectId);
        case "sprint_plan_preview":
          return briefs.sprintPlanPreview(projectId, {
            capacity: options.capacity,
            sprintId: options.sprintId,
          });
        case "swarm_attention":
          return briefs.swarmAttention(projectId);
        case "fleet_budget":
          return briefs.fleetBudget(projectId);
        case "exec_summary":
          return briefs.execSummary(projectId);
        case "standup":
          return briefs.standup(projectId);
        case "capacity":
          return briefs.capacity(projectId);
        case "assignment_plan":
          return briefs.assignmentPlan(projectId, { agentIds: options.agentIds });
        case "agent_scorecards":
          return briefs.agentScorecards(projectId, { days: options.days });
        case "trends":
          return briefs.trends(projectId, { periodDays: options.days });
        case "backlog_health":
          return briefs.backlogHealth(projectId);
        case "prd_funnel":
          return briefs.prdFunnel(projectId);
        case "critical_path":
          return briefs.criticalPath(projectId);
        case "bottlenecks":
          return briefs.bottlenecks(projectId);
        case "inflight_etas":
          return briefs.inflightEtas(projectId);
        case "policy_vs_actual":
          return briefs.policyVsActual(projectId);
        case "velocity_chart":
          return briefs.velocityChart(projectId, { lastN: options.lastN });
        case "burndown_chart":
          return briefs.burndownChart(projectId, options.sprintId);
        case "cycle_time_chart":
          return briefs.cycleTimeChart(projectId, { days: options.days, agentId: options.agentId });
        default:
          throw new DashboardNotFoundError(`Unknown brief: ${String(name)}`);
      }
    };
    return run() as Promise<DashboardBriefs[N]>;
  }

  async agents(options: PageParams & { includeOffline: boolean }): Promise<DashboardAgents> {
    return this.deps.agents().activityPage({
      includeOffline: options.includeOffline,
      limit: options.limit,
      cursor: options.cursor,
    });
  }

  /** The agent's own state; with a project, also its scorecard row. */
  async agent(agentId: string, projectId?: string): Promise<DashboardAgentDetail> {
    const state = await this.deps.agents().getAgentState(agentId);
    if (!state) throw new DashboardNotFoundError(`Agent not found: ${agentId}`);
    if (projectId === undefined) {
      return {
        ...state,
        caveats: [
          ...state.caveats,
          "No project is known (pass ?projectId= or set PROJECT_ID), so the scorecard is left out.",
        ],
      };
    }
    const scorecards = await this.deps.briefs().agentScorecards(projectId);
    const scorecard = scorecards.agents.find((a) => a.agentId === agentId);
    return { ...state, ...(scorecard === undefined ? {} : { scorecard }) };
  }

  /** An issue as a work item. A task id is the issue number. */
  async task(number: number, projectId?: string): Promise<DashboardTask> {
    const issue = await this.deps.issues().getIssue(String(number));
    if (!issue) throw new DashboardNotFoundError(`Task not found: #${number}`);
    const agents = this.deps.agents();
    const caveats: string[] = [];

    let claim: DashboardTask["claim"] = null;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_SCAN_PAGES && claim === null; page++) {
      const result = await agents.listAgentsPage({ limit: SCAN_PAGE, cursor });
      const holder = result.items.find((a) => a.currentTaskId === String(number));
      if (holder) claim = { agentId: holder.id, name: holder.name, status: holder.status };
      if (!result.pageInfo.hasMore || result.pageInfo.nextCursor === undefined) break;
      if (page === MAX_SCAN_PAGES - 1 && claim === null) {
        caveats.push(
          `Only the first ${MAX_SCAN_PAGES * SCAN_PAGE} registered agents were checked for a claim on this task.`
        );
      }
      cursor = result.pageInfo.nextCursor;
    }

    const workProducts = (
      await agents.listWorkProductsPage({ issueNumber: number, limit: TASK_WORK_PRODUCTS })
    ).items;
    const reviews = await this.reviewVerdicts(number);
    if (workProducts.length > 0 || reviews.length > 0) {
      caveats.push(
        "Only rejections are recorded as review verdicts; an approval leaves no record beyond the issue closing."
      );
    }

    let statusEnteredAt: string | undefined;
    if (projectId === undefined) {
      caveats.push(
        "No project is known (pass ?projectId= or set PROJECT_ID), so the time in status is left out."
      );
    } else {
      const snapshot = await this.deps.snapshots().take(projectId);
      statusEnteredAt = snapshot.items.find((i) => i.number === number)?.statusEnteredAt;
    }
    return {
      task: {
        number: issue.number,
        title: issue.title,
        url: issue.url,
        status: issue.status,
        labels: issue.labels,
        assignees: issue.assignees,
        blockedBy: issue.blockedBy ?? [],
        blocking: issue.blocking ?? [],
        updatedAt: issue.updatedAt,
      },
      ...(statusEnteredAt === undefined ? {} : { statusEnteredAt }),
      claim,
      workProducts,
      reviews,
      caveats,
    };
  }

  /** Rejection verdicts from the issue's comments, newest first. Comments are read oldest first, a bounded number of pages. */
  private async reviewVerdicts(issueNumber: number): Promise<DashboardReviewVerdict[]> {
    const verdicts: DashboardReviewVerdict[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_COMMENT_PAGES; page++) {
      const result = await this.deps
        .issues()
        .listIssueCommentsPage({ issueNumber, limit: SCAN_PAGE, cursor });
      for (const comment of result.items) {
        if (!comment.body.includes(REJECTION_HEADING)) continue;
        verdicts.push(parseRejection(comment.body, comment.createdAt));
      }
      if (!result.pageInfo.hasMore || result.pageInfo.nextCursor === undefined) break;
      cursor = result.pageInfo.nextCursor;
    }
    return verdicts.reverse().slice(0, MAX_REVIEWS);
  }

  /**
   * What an agent did lately, newest first, from the event store: its heartbeats and
   * deregistration (events about it) and the tool mutations it ran (events it caused). The
   * store cannot filter on the actor, so up to {@link MAX_ACTIVITY_SCANS} pages of `limit` events
   * are examined until `limit` of them match; a page can therefore hold up to `2 * limit - 1`.
   */
  async agentActivity(agentId: string, options: PageParams): Promise<DashboardAgentActivity> {
    const store = this.deps.events();
    const items: DashboardAgentActivityItem[] = [];
    let cursor = options.cursor;
    let more = false;
    for (let scan = 0; scan < MAX_ACTIVITY_SCANS; scan++) {
      const page = await store.getEventsPage({ limit: options.limit, cursor });
      for (const event of page.events) {
        const item = activityItemOf(event, agentId);
        if (item) items.push(item);
      }
      cursor = page.nextCursor;
      more = cursor !== undefined;
      if (!more || items.length >= options.limit) break;
    }
    return makeListResult(items, {
      ...(more && cursor !== undefined ? { nextCursor: cursor } : {}),
      view: "detail",
    });
  }

  sprints(projectId: string, options: PageParams & { status?: string }): Promise<DashboardSprints> {
    return this.deps.sprints().listSprintsPage({ projectId, ...options });
  }

  async currentSprint(projectId: string): Promise<DashboardCurrentSprint> {
    return { sprint: await this.deps.sprints().getCurrentSprint(true, projectId) };
  }

  milestones(
    options: PageParams & { status?: "open" | "closed" | "all" }
  ): Promise<DashboardMilestones> {
    return this.deps.milestones().listMilestonesPage(options);
  }

  /** Counts and dates of one milestone (by number); with a project, also its delivery forecast. */
  async milestone(number: number, projectId?: string): Promise<DashboardMilestone> {
    const m = await this.deps.milestones().getMilestoneMetrics(String(number));
    const metrics: DashboardMilestone["metrics"] = {
      id: m.id,
      title: m.title,
      ...(m.dueDate ? { dueDate: m.dueDate } : {}),
      openIssues: m.openIssues,
      closedIssues: m.closedIssues,
      totalIssues: m.totalIssues,
      completionPercentage: m.completionPercentage,
      status: m.status,
      isOverdue: m.isOverdue,
      isAtRisk: m.isAtRisk,
      ...(m.daysRemaining === undefined ? {} : { daysRemaining: m.daysRemaining }),
      ...(m.daysOverdue === undefined ? {} : { daysOverdue: m.daysOverdue }),
    };
    if (projectId === undefined) {
      return {
        metrics,
        caveats: [
          "No project is known (pass ?projectId= or set PROJECT_ID), so the delivery forecast is left out.",
        ],
      };
    }
    const briefs = this.deps.briefs();
    const brief = await briefs.milestoneHealth(projectId, number);
    const health = brief.milestones.find((h) => h.milestone.number === number);
    const caveats = health === undefined ? ["The project has no forecast for this milestone."] : [];
    let items: DashboardMilestone["items"];
    try {
      items = await briefs.milestoneItems(projectId, number);
    } catch (error) {
      if (!(error instanceof ResourceNotFoundError)) throw error;
      caveats.push("The project snapshot does not include this milestone's items.");
    }
    return {
      metrics,
      ...(health === undefined ? {} : { health }),
      ...(items === undefined ? {} : { items }),
      caveats,
    };
  }

  /** The repository's projects the caller may address: those of a foreign owner are left out. */
  async projects(
    options: PageParams & { status?: "active" | "closed" | "all" }
  ): Promise<DashboardProjects> {
    return this.deps
      .projectScope()
      .filterProjects(await this.deps.projects().listProjectsPage(options));
  }

  async policy(): Promise<DashboardPolicy> {
    const { owner, repo } = this.deps.config;
    const opsPolicy = await this.deps.opsPolicy().get();
    const report = describePolicy({
      actionPolicy: this.deps.actionPolicy(),
      reclaimEnabled: this.deps.reclaimEnabled(),
      auditEnabled: this.deps.audit().enabled,
      opsPolicy,
    });
    return {
      ...report,
      review: { slaHours: report.team.insightThresholds.effective.reviewQueueHours },
      repos: { configured: `${owner}/${repo}`, allowList: [...this.deps.repoAllowList()] },
    };
  }

  reviewQueue(projectId: string, options: { limit?: number }): Promise<DashboardReviewQueue> {
    return this.deps.briefs().reviewQueue(projectId, options);
  }

  setup(projectId: string | undefined): Promise<DashboardSetup> {
    return this.deps.setup().evaluate({ projectId });
  }

  async auditSummary(options: { since?: string; until?: string }): Promise<DashboardAuditSummary> {
    if (!this.deps.audit().enabled) {
      throw new DashboardUnavailableError(
        "The mutation audit log is disabled. Set AUDIT_LOG_ENABLED=true and restart the server."
      );
    }
    return this.deps.auditSummary().summarize(options);
  }

  async events(
    options: PageParams & { resourceType?: string; resourceId?: string; kind?: string }
  ): Promise<DashboardEvents> {
    const page = await this.deps.events().getEventsPage(options);
    return makeListResult(page.events.map(toCloudEvent), {
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      view: "detail",
    });
  }

  async audit(
    options: PageParams & { actor?: string; tool?: string; outcome?: "success" | "error" }
  ): Promise<DashboardAudit> {
    const audit = this.deps.audit();
    if (!audit.enabled) {
      throw new DashboardUnavailableError(
        "The mutation audit log is disabled. Set AUDIT_LOG_ENABLED=true and restart the server."
      );
    }
    const page = await audit.queryPage(options);
    return {
      ...page,
      items: page.items.map((record) => ({
        ts: record.ts,
        actor: record.actor,
        tool: record.tool,
        action: record.action,
        target: record.target,
        outcome: record.outcome,
        durationMs: record.durationMs,
        ...(record.error === undefined ? {} : { error: redactSecretPatterns(record.error) }),
      })),
    };
  }

  async doctor(projectId: string | undefined): Promise<DashboardDoctor> {
    // Only an explicit project is fenced: the doctor is how an operator finds a foreign PROJECT_ID.
    if (projectId) await this.assertProjectAllowed(projectId);
    return this.deps
      .doctor()
      .run({ projectId: projectId || this.deps.config.defaultProjectId || undefined });
  }

  ack(
    projectId: string,
    insightId: string,
    request: DashboardAckRequest,
    viewer: string
  ): Promise<DashboardAckResult> {
    return this.write(
      "ack",
      insightId,
      viewer,
      { projectId, role: request.role, ttlHours: request.ttlHours },
      () =>
        this.deps.insights().ack({
          projectId,
          insightId,
          role: request.role,
          by: viewer,
          ttlHours: request.ttlHours,
        })
    );
  }

  snooze(
    projectId: string,
    insightId: string,
    request: DashboardSnoozeRequest,
    viewer: string
  ): Promise<DashboardSnoozeResult> {
    return this.write(
      "snooze",
      insightId,
      viewer,
      { projectId, role: request.role, until: request.until },
      () =>
        this.deps.insights().snooze({
          projectId,
          insightId,
          role: request.role,
          until: request.until,
          by: viewer,
        })
    );
  }

  unsnooze(
    projectId: string,
    insightId: string,
    role: InsightRole,
    viewer: string
  ): Promise<DashboardUnsnoozeResult> {
    return this.write("unsnooze", insightId, viewer, { projectId, role }, () =>
      this.deps.insights().unsnooze({ projectId, insightId, role })
    );
  }

  /**
   * The one path every dashboard write takes: the permission policy first (a refusal is audited
   * as an error, like a refused tool call), then the service, then one audit record under the
   * viewer. A refused outcome becomes a typed error carrying the service's code.
   */
  private async write<T>(
    action: "ack" | "snooze" | "unsnooze",
    insightId: string,
    viewer: string,
    args: Record<string, unknown>,
    run: () => Promise<ActionOutcome<T>>
  ): Promise<{ ok: true; data: T; nextActions: ActionOutcome<T>["nextActions"] }> {
    const audit = this.deps.audit();
    const meta = { tool: WRITE_TOOL, action, target: `insight:${insightId}`, actor: viewer, args };
    const denial = actionDenialReason(this.deps.actionPolicy(), WRITE_TOOL, action, "write");
    if (denial !== undefined) {
      await audit.trackMutation(
        meta,
        async () => undefined,
        () => `PolicyDenied: ${denial}`
      );
      throw new DashboardPolicyDeniedError(
        `${denial}. Change MCP_READ_ONLY / MCP_DENY_ACTIONS in the server environment and restart the server.`
      );
    }
    const outcome = await audit.trackMutation(meta, run, (o) => (o.ok ? undefined : o.code));
    if (!outcome.ok || outcome.data === undefined) {
      const code = outcome.code ?? "REFUSED";
      throw new DashboardRefusedError(
        refusalMessage(code, insightId, outcome.state),
        code,
        code === "INSIGHT_NOT_FOUND" ? 404 : 400
      );
    }
    return { ok: true, data: outcome.data, nextActions: outcome.nextActions };
  }
}

function refusalMessage(
  code: string,
  insightId: string,
  state: Record<string, unknown> | undefined
): string {
  switch (code) {
    case "INSIGHT_NOT_FOUND":
      return `Insight not found: ${insightId} (it may be resolved already, or a group's members changed)`;
    case "INSIGHT_NOT_FOR_ROLE":
      return `Insight ${insightId} is not addressed to that role${
        Array.isArray(state?.roles) ? `; it is for ${(state.roles as string[]).join(", ")}` : ""
      }`;
    case "INVALID_SNOOZE_UNTIL":
      return "until must be an ISO-8601 instant in the future";
    default:
      return `The insight service refused the request (${code})`;
  }
}

/** Reads the reviewer and feedback back out of the comment `rejectTask` writes. */
function parseRejection(body: string, createdAt: string): DashboardReviewVerdict {
  const reviewer = /\*\*Reviewer:\*\* (.+?) \(`([^`]+)`\)/.exec(body);
  const feedback = /\*\*Feedback:\*\* ([\s\S]*?)\n\*\*Rejected at:\*\*/.exec(body);
  const rejectedAt = /\*\*Rejected at:\*\* (\S+)/.exec(body)?.[1];
  return {
    verdict: "rejected",
    ...(reviewer ? { reviewer: reviewer[1], reviewerId: reviewer[2] } : {}),
    feedback: redactSecretPatterns((feedback?.[1] ?? body).trim()),
    at: rejectedAt !== undefined && !Number.isNaN(Date.parse(rejectedAt)) ? rejectedAt : createdAt,
  };
}

/** The activity row for an event that concerns `agentId`, else undefined. */
function activityItemOf(
  event: {
    id: string;
    timestamp: string;
    kind?: string;
    subject?: string;
    resourceId: string;
    data: unknown;
    metadata?: Record<string, unknown>;
  },
  agentId: string
): DashboardAgentActivityItem | undefined {
  const data =
    event.data !== null && typeof event.data === "object"
      ? (event.data as Record<string, unknown>)
      : {};
  const kind = event.kind ?? "";
  const aboutAgent =
    (kind === "agent.heartbeat" || kind === "agent.deregistered") &&
    (data.agentId === agentId || event.resourceId === agentId);
  const causedByAgent = kind === "mutation.completed" && event.metadata?.actor === agentId;
  if (!aboutAgent && !causedByAgent) return undefined;
  return {
    id: event.id,
    time: event.timestamp,
    kind,
    ...(event.subject === undefined ? {} : { target: event.subject }),
    ...(causedByAgent && typeof data.tool === "string" ? { tool: data.tool } : {}),
    ...(causedByAgent && typeof data.action === "string" ? { action: data.action } : {}),
    ...(typeof data.progress === "number" ? { progress: data.progress } : {}),
  };
}
