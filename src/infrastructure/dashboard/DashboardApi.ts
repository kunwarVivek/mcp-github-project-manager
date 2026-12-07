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
import type { OpsPolicyProvider } from "../../domain/policy";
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
    /** The server's default project (`INSIGHT_PROJECT_ID`); empty when unset. */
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
  /** The team policy whose stale threshold the agents view applies. */
  opsPolicy(): OpsPolicyProvider;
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
        "projectId is required: pass ?projectId=<GitHub Project node id>, or set INSIGHT_PROJECT_ID on the server."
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
          if (options.milestone === undefined) {
            throw new ValidationError(
              "release_readiness needs ?milestone=<number or title> to judge one release."
            );
          }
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
        default:
          throw new DashboardNotFoundError(`Unknown brief: ${String(name)}`);
      }
    };
    return run() as Promise<DashboardBriefs[N]>;
  }

  async agents(options: PageParams & { includeOffline: boolean }): Promise<DashboardAgents> {
    const { stale } = await this.deps.opsPolicy().get();
    return this.deps.agents().activityPage({
      includeOffline: options.includeOffline,
      staleAfterMinutes: stale.defaultMinutes,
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
