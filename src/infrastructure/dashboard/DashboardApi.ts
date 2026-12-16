import { buildReleaseReadiness } from "../../domain/briefs/release-readiness";
import type { ReleaseReadinessBrief } from "../../domain/briefs/types";
import { makeListResult } from "../../domain/contract";
import type {
  DashboardAgentState,
  DashboardAgents,
  DashboardAttention,
  DashboardAudit,
  DashboardBriefName,
  DashboardBriefs,
  DashboardCurrentSprint,
  DashboardDoctor,
  DashboardEvents,
  DashboardInsights,
  DashboardMeta,
  DashboardMilestones,
  DashboardSprints,
} from "../../domain/dashboard/api";
import { ValidationError } from "../../domain/errors";
import { type InsightRole, InsightRoleSchema } from "../../domain/insights/types";
import type { Milestone } from "../../domain/types";
import type { AgentQueryService } from "../../services/agent/AgentQueryService";
import type { BriefService } from "../../services/briefs/BriefService";
import type { InsightService } from "../../services/insights/InsightService";
import type { MilestoneService } from "../../services/MilestoneService";
import type { DoctorService } from "../../services/ops/DoctorService";
import type { SprintPlanningService } from "../../services/SprintPlanningService";
import { toCloudEvent } from "../events/EventEnvelope";
import type { EventStore } from "../events/EventStore";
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
  briefs(): Pick<
    BriefService,
    | "sprintHealth"
    | "milestoneHealth"
    | "releaseReadiness"
    | "statusUpdateDraft"
    | "sprintPlanPreview"
    | "swarmAttention"
    | "fleetBudget"
  >;
  insights(): Pick<InsightService, "list" | "listAllPage">;
  agents(): Pick<AgentQueryService, "activityPage" | "getAgentState">;
  sprints(): Pick<SprintPlanningService, "listSprintsPage" | "getCurrentSprint">;
  milestones(): Pick<MilestoneService, "listMilestonesPage">;
  events(): Pick<EventStore, "getEventsPage">;
  audit(): Pick<MutationAuditLog, "enabled" | "queryPage">;
  doctor(): Pick<DoctorService, "run">;
}

export interface PageParams {
  limit: number;
  cursor?: string;
}

const MAX_MILESTONE_PAGES = 5;

const openIssuesOf = (m: Milestone): number =>
  m.progress ? m.progress.total - m.progress.complete : 0;

/**
 * The milestone a release question defaults to: the earliest due date still ahead, else the
 * most overdue one, else (none is dated) the one with the most open issues.
 */
export function nearestDueMilestone(
  open: readonly Milestone[],
  now: number
): Milestone | undefined {
  const dated = open
    .filter((m) => m.dueDate !== undefined && !Number.isNaN(Date.parse(m.dueDate)))
    .sort((a, b) => Date.parse(a.dueDate as string) - Date.parse(b.dueDate as string));
  const upcoming = dated.find((m) => Date.parse(m.dueDate as string) >= now);
  if (upcoming) return upcoming;
  if (dated.length > 0) return dated[0];
  return [...open].sort((a, b) => openIssuesOf(b) - openIssuesOf(a) || a.number - b.number)[0];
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

/**
 * The read model behind `/api/v1`. It only composes the services the MCP tools
 * already use; no business rule lives here. Every method is read-only.
 */
export class DashboardApi {
  constructor(private readonly deps: DashboardApiDeps) {}

  /** The explicit project, else the server default; throws a 400-class error naming the env var. */
  resolveProjectId(requested: string | undefined): string {
    const projectId = requested || this.deps.config.defaultProjectId;
    if (!projectId) {
      throw new ValidationError(
        "projectId is required: pass ?projectId=<GitHub Project node id>, or set PROJECT_ID on the server."
      );
    }
    return projectId;
  }

  meta(): DashboardMeta {
    const { owner, repo, defaultProjectId, version, features } = this.deps.config;
    return {
      owner,
      repo,
      projectId: defaultProjectId || null,
      version,
      roles: [...InsightRoleSchema.options],
      features: { ...features },
    };
  }

  attention(projectId: string, role: InsightRole): Promise<DashboardAttention> {
    return this.deps.insights().list({ projectId, role });
  }

  insights(projectId: string, page: PageParams): Promise<DashboardInsights> {
    return this.deps.insights().listAllPage(projectId, page);
  }

  brief<N extends DashboardBriefName>(
    name: N,
    projectId: string,
    options: { sprintId?: string; milestone?: number | string; capacity?: number }
  ): Promise<DashboardBriefs[N]> {
    const briefs = this.deps.briefs();
    const run = async (): Promise<DashboardBriefs[DashboardBriefName]> => {
      switch (name) {
        case "sprint_health":
          return briefs.sprintHealth(projectId, options.sprintId);
        case "milestone_health":
          return briefs.milestoneHealth(projectId, options.milestone);
        case "release_readiness":
          return options.milestone === undefined
            ? this.nearestReleaseReadiness(projectId)
            : briefs.releaseReadiness(projectId, options.milestone);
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
        default:
          throw new DashboardNotFoundError(`Unknown brief: ${String(name)}`);
      }
    };
    return run() as Promise<DashboardBriefs[N]>;
  }

  /**
   * No milestone named: judge the nearest-due open one, so the answer says which release it
   * judged. With no open milestone there is nothing to judge: an empty readiness that says so.
   */
  private async nearestReleaseReadiness(projectId: string): Promise<ReleaseReadinessBrief> {
    const open: Milestone[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_MILESTONE_PAGES; page++) {
      const result = await this.deps
        .milestones()
        .listMilestonesPage({ status: "open", limit: 100, cursor });
      open.push(...result.items);
      if (!result.pageInfo.hasMore || result.pageInfo.nextCursor === undefined) break;
      cursor = result.pageInfo.nextCursor;
    }

    const target = nearestDueMilestone(open, Date.now());
    const briefs = this.deps.briefs();
    if (target === undefined) {
      const {
        milestones: _none,
        windowDays: _window,
        ...base
      } = await briefs.milestoneHealth(projectId);
      return {
        ...base,
        caveats: [
          ...base.caveats.filter((c) => c !== "No open milestones to judge."),
          "No open milestone: there is no release to judge, so nothing is blocking. Create a milestone to track one.",
        ],
        nextActions: [
          {
            tool: "manage_milestones",
            args: { action: "list", status: "all" },
            effect: "read",
            reason: "See which milestones exist",
          },
        ],
        readiness: buildReleaseReadiness([], new Date(base.generatedAt)),
      };
    }
    const brief = await briefs.releaseReadiness(projectId, target.number);
    return {
      ...brief,
      caveats: [
        `No milestone was named: judged the ${target.dueDate === undefined ? "open milestone with the most open issues" : "nearest-due open milestone"} "${target.title}" (#${target.number}). Pass ?milestone=<number or title> to judge another.`,
        ...brief.caveats,
      ],
    };
  }

  async agents(options: PageParams & { includeOffline: boolean }): Promise<DashboardAgents> {
    return this.deps.agents().activityPage({
      includeOffline: options.includeOffline,
      limit: options.limit,
      cursor: options.cursor,
    });
  }

  async agent(agentId: string): Promise<DashboardAgentState> {
    const state = await this.deps.agents().getAgentState(agentId);
    if (!state) throw new DashboardNotFoundError(`Agent not found: ${agentId}`);
    return state;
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

  doctor(projectId: string | undefined): Promise<DashboardDoctor> {
    return this.deps
      .doctor()
      .run({ projectId: projectId || this.deps.config.defaultProjectId || undefined });
  }
}
