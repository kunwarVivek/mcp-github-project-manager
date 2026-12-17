import {
  type AgentHealth,
  type AgentHealthCounts,
  type AgentHealthState,
  type ClassifiedAgent,
  classifyAgentHealth,
  countHealth,
  healthSeverityRank,
  staleBulkNext,
  staleLimitFor,
} from "../../domain/agent-health";
import {
  type Agent,
  type AgentActivityEntry,
  type AgentOperationalStatus,
  type AgentRole,
  agentKey,
  type BudgetStatus,
  type WorkProduct,
} from "../../domain/agent-orchestration-types";
import { type ListResult, makeListResult } from "../../domain/contract";
import type { NextAction } from "../../domain/contract/actions";
import { listFromRestPage, restPageFromCursor } from "../../domain/contract/paging";
import { effectiveInsightThresholds } from "../../domain/insights/thresholds";
import { defaultOpsPolicyDocument, type OpsPolicyProvider } from "../../domain/policy";
import type { AgentStore } from "../../infrastructure/agent/AgentStore";
import type { WorkProductStore } from "../../infrastructure/agent/WorkProductStore";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import { currentPrincipal } from "../../infrastructure/mcp/caller-context";
import type { AgentBudgetService } from "./AgentBudgetService";
import type { AgentHeartbeatResolver, ResolvedHeartbeat } from "./AgentHeartbeatResolver";
import {
  DEFAULT_STALE_AFTER_MINUTES,
  isAgentStale,
  isExternalWorker,
  lastSeenAt,
  staleThresholdMs,
} from "./AgentStaleness";

/** One page of an in-memory collection, with the opaque `limit` + `cursor` vocabulary of contract v2. */
export function pageOfArray<T>(
  items: readonly T[],
  options: { limit: number; cursor?: string }
): ListResult<T> {
  const page = restPageFromCursor(options.cursor);
  const start = (page - 1) * options.limit;
  const end = start + options.limit;
  return listFromRestPage(items.slice(start, end), {
    page,
    perPage: options.limit,
    hasNext: end < items.length,
    total: items.length,
  });
}

/** The agent's held task as the issue tracker shows it now. */
export interface HeldTask {
  taskId: string;
  issueNumber: number;
  title: string;
  url?: string;
  /** GitHub issue state (`open` | `closed`); absent when the issue could not be read. */
  issueState?: string;
  progress?: number;
  branch?: string;
}

/** Everything an agent needs to decide its next step, in one read. */
export interface AgentState {
  agent: {
    id: string;
    name: string;
    role: AgentRole;
    runtime: Agent["runtime"];
    status: AgentOperationalStatus;
    capabilities: string[];
    parentAgentId?: string;
  };
  /** Null when the agent holds no task. */
  task: HeldTask | null;
  /** Null when the budget could not be read (see `caveats`). */
  budget: BudgetStatus | null;
  heartbeat: {
    lastHeartbeat?: string;
    source?: ResolvedHeartbeat["source"];
    ageMinutes?: number;
    staleAfterMinutes: number;
    isStale: boolean;
  };
  /** The newest rejection feedback on the held task, while the agent is (re)working on it. */
  reworkFeedback?: { body: string; rejectedAt: string };
  /** Present while the held task awaits review: how long it has waited since submission, against the SLA. */
  review?: ReviewWait;
  caveats: string[];
}

/**
 * A submission's wait for a verdict. `submittedAt` is absent when the record predates the stamp.
 * `silentMinutes` is how long the submitter itself has been silent (its beats while waiting are
 * recorded) and `submitterSilent` whether that is past the stale limit: a reviewer or EM reading
 * this state tells a crashed submitter from a live one.
 */
export interface ReviewWait {
  submittedAt?: string;
  waitingMinutes?: number;
  slaMinutes: number;
  overSla: boolean;
  silentMinutes?: number;
  submitterSilent?: boolean;
}

export interface SwarmAgentStatus {
  id: string;
  name: string;
  role: AgentRole;
  status: AgentOperationalStatus;
  currentTask: { id: string; title?: string } | null;
  lastHeartbeat?: string;
  heartbeatAge: string;
  /** The shared health verdict (exhausted, stale, blocked, working, idle, offline). */
  health: AgentHealthState;
  isStale: boolean;
  isBlocked: boolean;
  budget: { usagePercent: number; isWarning: boolean; isExhausted: boolean } | null;
}

/** Fleet totals by health state (they sum to `totalAgents`) and the agents, most urgent first. */
export interface SwarmStatus extends AgentHealthCounts {
  totalAgents: number;
  agents: ListResult<SwarmAgentStatus>;
}

export interface AgentQueryDeps {
  factory: Pick<GitHubRepositoryFactory, "getOctokit" | "getConfig">;
  store: Pick<AgentStore, "listAgents" | "getAgent">;
  budgets: Pick<AgentBudgetService, "getBudgetStatus">;
  heartbeats: Pick<AgentHeartbeatResolver, "resolve">;
  workProducts: Pick<WorkProductStore, "listForIssue">;
  /** Work-product completions per agent today; only read when an activity page is non-empty. */
  completedToday: () => Promise<Map<string, number>>;
  /** Newest rejection feedback recorded on an issue. */
  reworkFeedback: (
    issueNumber: number
  ) => Promise<{ body: string; rejectedAt: string } | undefined>;
  /** Team policy: each role's stale limit. Defaults to the policy defaults. */
  opsPolicy?: OpsPolicyProvider;
  /** Minutes a submission may wait for a verdict. Defaults to the team policy's `reviewQueueHours` threshold. */
  reviewSlaMinutes?: number;
  now?: () => Date;
}

/**
 * Read side of the agent registry: paged lists, an agent's own state and the
 * swarm dashboard. Every list is a `ListResult`; heartbeats are resolved only
 * for the agents on the returned page.
 */
export class AgentQueryService {
  private readonly now: () => Date;

  constructor(private readonly deps: AgentQueryDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async listAgentsPage(options: {
    role?: AgentRole;
    status?: AgentOperationalStatus;
    limit: number;
    cursor?: string;
  }): Promise<ListResult<Agent>> {
    const agents = (await this.deps.store.listAgents()).filter(
      (a) =>
        (options.role === undefined || a.role === options.role) &&
        (options.status === undefined || a.status === options.status)
    );
    return pageOfArray(agents, options);
  }

  /**
   * `staleAfterMinutes` is a flat limit; omitted, each agent's role limit in the team policy
   * applies, as in the attention panel.
   */
  async activityPage(options: {
    includeOffline: boolean;
    staleAfterMinutes?: number;
    limit: number;
    cursor?: string;
  }): Promise<ListResult<AgentActivityEntry>> {
    const registry = await this.deps.store.listAgents();
    const visible = options.includeOffline
      ? registry
      : registry.filter((a) => a.status !== "offline");
    const page = pageOfArray(visible, options);
    if (page.items.length === 0) return { ...page, items: [] };

    const [heartbeats, completedToday, stalePolicy] = await Promise.all([
      this.deps.heartbeats.resolve(registry, page.items),
      this.deps.completedToday(),
      this.stalePolicy(),
    ]);
    const now = this.now();
    const items = await Promise.all(
      page.items.map(async (agent): Promise<AgentActivityEntry> => {
        const heartbeat = heartbeats.get(agent.id);
        const lastHb = heartbeat?.lastHeartbeat ? new Date(heartbeat.lastHeartbeat) : undefined;
        const ageMs = lastHb ? now.getTime() - lastHb.getTime() : undefined;
        let budgetStatus: AgentActivityEntry["budgetStatus"];
        try {
          const status = await this.deps.budgets.getBudgetStatus(agent.id);
          budgetStatus = {
            usagePercent: status.usagePercent,
            isWarning: status.isWarning,
            isExhausted: status.isExhausted,
          };
        } catch {
          // Budget status is optional on an activity row; absent when it cannot be read.
        }
        const health = this.classify(agent, heartbeat?.lastHeartbeat, budgetStatus?.isExhausted, {
          now: now.getTime(),
          stalePolicy,
          flatMinutes: options.staleAfterMinutes,
        });
        return {
          agent: {
            id: agent.id,
            name: agent.name,
            role: agent.role,
            runtime: agent.runtime,
            status: agent.status,
          },
          currentTask: agent.currentTaskId
            ? {
                issueId: agent.currentTaskId,
                title: agent.currentTaskTitle ?? "Unknown",
                progress: heartbeat?.progress,
                branch: heartbeat?.workBranch,
                // No dedicated claimedAt on Agent: the registry beat set at claim is the closest.
                claimedAt: agent.lastHeartbeat ?? agent.registeredAt,
              }
            : undefined,
          lastHeartbeat: heartbeat?.lastHeartbeat,
          heartbeatSource: heartbeat?.source,
          heartbeatAge: ageMs != null ? `${Math.round(ageMs / 60000)}m` : undefined,
          isStale: isAgentStale(
            agent,
            now.getTime(),
            staleThresholdMs(
              options.staleAfterMinutes ?? staleLimitFor(stalePolicy, agent.role, undefined)
            ),
            heartbeat?.lastHeartbeat
          ),
          health,
          budgetStatus,
          completedToday: completedToday.get(agent.id) ?? 0,
        };
      })
    );
    return { ...page, items };
  }

  async listWorkProductsPage(options: {
    issueNumber: number;
    limit: number;
    cursor?: string;
  }): Promise<ListResult<WorkProduct>> {
    const products = await this.deps.workProducts.listForIssue(options.issueNumber);
    // Newest first: a reviewer wants the latest submission on the first page.
    return pageOfArray([...products].reverse(), options);
  }

  /** The agent's own state, or undefined when no such agent is registered. */
  async getAgentState(
    agentId: string,
    options: { staleAfterMinutes?: number } = {}
  ): Promise<AgentState | undefined> {
    const registry = await this.deps.store.listAgents();
    const agent = registry.find((a) => a.id === agentId);
    if (!agent) return undefined;

    const staleAfterMinutes = options.staleAfterMinutes ?? DEFAULT_STALE_AFTER_MINUTES;
    const now = this.now();
    const caveats: string[] = [];
    const heartbeat = (await this.deps.heartbeats.resolve(registry, [agent])).get(agent.id);

    let budget: BudgetStatus | null = null;
    try {
      budget = await this.deps.budgets.getBudgetStatus(agent.id);
    } catch (error) {
      caveats.push(`Budget could not be read: ${errorText(error)}`);
    }

    const issueNumber = agent.currentTaskId ? Number.parseInt(agent.currentTaskId, 10) : Number.NaN;
    let task: HeldTask | null = null;
    let reworkFeedback: AgentState["reworkFeedback"];
    if (agent.currentTaskId && Number.isInteger(issueNumber) && issueNumber > 0) {
      task = {
        taskId: agent.currentTaskId,
        issueNumber,
        title: agent.currentTaskTitle ?? `#${issueNumber}`,
        progress: heartbeat?.progress,
        branch: heartbeat?.workBranch,
      };
      try {
        const config = this.deps.factory.getConfig();
        const { data: issue } = await this.deps.factory.getOctokit().rest.issues.get({
          owner: config.owner,
          repo: config.repo,
          issue_number: issueNumber,
        });
        task = { ...task, title: issue.title, url: issue.html_url, issueState: issue.state };
      } catch (error) {
        caveats.push(`Issue #${issueNumber} could not be read: ${errorText(error)}`);
      }
      if (agent.status !== "needs_review") {
        try {
          reworkFeedback = await this.deps.reworkFeedback(issueNumber);
        } catch (error) {
          caveats.push(`Rework feedback could not be read: ${errorText(error)}`);
        }
      }
    }

    let review: ReviewWait | undefined;
    if (task && agent.status === "needs_review") {
      const silent = {
        silentMinutes: Math.max(
          0,
          Math.floor(
            (now.getTime() - new Date(lastSeenAt(agent, heartbeat?.lastHeartbeat)).getTime()) /
              60000
          )
        ),
        submitterSilent: isAgentStale(
          agent,
          now.getTime(),
          staleThresholdMs(staleAfterMinutes),
          heartbeat?.lastHeartbeat
        ),
      };
      const slaMinutes =
        this.deps.reviewSlaMinutes ??
        effectiveInsightThresholds((await this.policy()).insights.thresholds).reviewQueueHours * 60;
      const submittedMs = agent.reviewSubmittedAt
        ? new Date(agent.reviewSubmittedAt).getTime()
        : Number.NaN;
      if (Number.isNaN(submittedMs)) {
        caveats.push("The submission time is not recorded: the review wait cannot be measured.");
        review = { slaMinutes, overSla: false, ...silent };
      } else {
        const waitingMinutes = Math.max(0, Math.floor((now.getTime() - submittedMs) / 60000));
        review = {
          submittedAt: agent.reviewSubmittedAt,
          waitingMinutes,
          slaMinutes,
          overSla: waitingMinutes > slaMinutes,
          ...silent,
        };
      }
    }

    const lastHeartbeat = heartbeat?.lastHeartbeat ?? agent.lastHeartbeat;
    return {
      agent: {
        id: agent.id,
        name: agent.name,
        role: agent.role,
        runtime: agent.runtime,
        status: agent.status,
        capabilities: agent.capabilities,
        ...(agent.parentAgentId ? { parentAgentId: agent.parentAgentId } : {}),
      },
      task,
      budget,
      heartbeat: {
        lastHeartbeat,
        source: heartbeat?.source,
        ageMinutes: lastHeartbeat
          ? Math.max(0, Math.round((now.getTime() - new Date(lastHeartbeat).getTime()) / 60000))
          : undefined,
        staleAfterMinutes,
        isStale: isAgentStale(
          agent,
          now.getTime(),
          staleThresholdMs(staleAfterMinutes),
          heartbeat?.lastHeartbeat
        ),
      },
      ...(reworkFeedback ? { reworkFeedback } : {}),
      ...(review ? { review } : {}),
      caveats,
    };
  }

  /**
   * The state of the root agent registered under `name` (and `runtime`, when given): how a
   * restarted agent finds itself without its id. Identity is the normalized (name, runtime,
   * owner login); the owner defaults to the remote principal, else `local`. Subagents are not
   * found by name. Undefined when none matches; when several owners share the name, the caller's
   * own record wins, else the most recently seen, and a caveat says so.
   */
  async getAgentStateByName(
    name: string,
    runtime?: Agent["runtime"],
    options: { ownerLogin?: string; staleAfterMinutes?: number } = {}
  ): Promise<AgentState | undefined> {
    const wantName = agentKey(name, "x", "x").split(":")[0];
    const wantRuntime =
      runtime === undefined ? undefined : agentKey("x", runtime, "x").split(":")[1];
    const keyOf = (a: Agent): string[] =>
      (a.agentKey ?? agentKey(a.name, a.runtime, a.ownerPrincipal ?? "local")).split(":");
    const matches = (await this.deps.store.listAgents()).filter((a) => {
      if (a.parentAgentId) return false;
      const [keyName, keyRuntime] = keyOf(a);
      return keyName === wantName && (wantRuntime === undefined || keyRuntime === wantRuntime);
    });
    if (matches.length === 0) return undefined;

    const wantOwner = agentKey("x", "x", options.ownerLogin ?? currentPrincipal() ?? "local").split(
      ":"
    )[2];
    const own = matches.find((a) => keyOf(a)[2] === wantOwner);
    const newest = [...matches].sort(
      (a, b) => Date.parse(lastSeenAt(b)) - Date.parse(lastSeenAt(a))
    )[0];
    const chosen = own ?? newest;
    const state = await this.getAgentState(chosen.id, options);
    if (state && matches.length > 1) {
      state.caveats.push(
        `${matches.length} agents are registered under the name "${name}"; this is ${own ? "the one owned by the caller" : "the most recently seen"} (${chosen.id}).`
      );
    }
    return state;
  }

  /**
   * One agent's health by the shared rule, or undefined when no such agent is registered.
   * `staleAfterMinutes` is a flat limit; omitted, the agent's role limit in the team policy applies.
   */
  async agentHealth(
    agentId: string,
    options: { staleAfterMinutes?: number } = {}
  ): Promise<AgentHealth | undefined> {
    const registry = await this.deps.store.listAgents();
    const agent = registry.find((a) => a.id === agentId);
    if (!agent) return undefined;
    const [heartbeats, stalePolicy] = await Promise.all([
      this.deps.heartbeats.resolve(registry, [agent]),
      this.stalePolicy(),
    ]);
    let exhausted: boolean | undefined;
    try {
      exhausted = (await this.deps.budgets.getBudgetStatus(agent.id)).isExhausted;
    } catch {
      // Unknown budget: the registry status decides.
    }
    return this.classify(agent, heartbeats.get(agent.id)?.lastHeartbeat, exhausted, {
      now: this.now().getTime(),
      stalePolicy,
      flatMinutes: options.staleAfterMinutes,
    });
  }

  /**
   * Fleet dashboard: totals over the whole registry by the shared health rule, the agents one
   * page at a time, most urgent first (exhausted, stale holding a claim, stale, blocked, working,
   * idle, offline). `nextActions` are the bulk calls that clear the stale agents.
   * `staleAfterMinutes` is a flat limit; omitted, each agent's role limit in the team policy applies.
   */
  async swarmStatus(options: {
    staleAfterMinutes?: number;
    limit: number;
    cursor?: string;
  }): Promise<{ status: SwarmStatus; nextActions: NextAction[] }> {
    const agents = await this.deps.store.listAgents();
    const now = this.now().getTime();
    const [stalePolicy, heartbeats] = await Promise.all([
      this.stalePolicy(),
      // Working agents beat onto their claimed item, idle ones into the registry.
      this.deps.heartbeats.resolve(agents),
    ]);

    const statuses = await Promise.all(
      agents.map(async (agent) => {
        const latest = heartbeats.get(agent.id)?.lastHeartbeat;
        const lastHb = latest ? new Date(latest).getTime() : 0;
        let budget: BudgetStatus | undefined;
        try {
          budget = await this.deps.budgets.getBudgetStatus(agent.id);
        } catch {
          // A budget that cannot be read is reported as null, never as healthy.
        }
        const health = this.classify(agent, latest, budget?.isExhausted, {
          now,
          stalePolicy,
          flatMinutes: options.staleAfterMinutes,
        });
        const row: SwarmAgentStatus = {
          id: agent.id,
          name: agent.name,
          role: agent.role,
          status: agent.status,
          currentTask: agent.currentTaskId
            ? { id: agent.currentTaskId, title: agent.currentTaskTitle }
            : null,
          lastHeartbeat: latest,
          heartbeatAge: lastHb ? `${Math.round((now - lastHb) / 60000)}m ago` : "never",
          health: health.state,
          isStale: health.state === "stale",
          isBlocked: health.state === "blocked",
          budget: budget
            ? {
                usagePercent: budget.usagePercent,
                isWarning: budget.isWarning,
                isExhausted: budget.isExhausted,
              }
            : null,
        };
        return { row, health };
      })
    );

    statuses.sort(
      (a, b) =>
        healthSeverityRank(a.health) - healthSeverityRank(b.health) ||
        (b.health.silentMinutes ?? Number.POSITIVE_INFINITY) -
          (a.health.silentMinutes ?? Number.POSITIVE_INFINITY) ||
        a.row.id.localeCompare(b.row.id)
    );
    const classified: ClassifiedAgent[] = statuses.map((s) => ({ id: s.row.id, health: s.health }));
    const rows = statuses.map((s) => s.row);
    return {
      status: {
        totalAgents: agents.length,
        ...countHealth(statuses.map((s) => s.health)),
        agents: rows.length === 0 ? makeListResult([]) : pageOfArray(rows, options),
      },
      nextActions: staleBulkNext(classified.filter((c) => c.health.state === "stale")),
    };
  }

  private async policy() {
    return (this.deps.opsPolicy ?? { get: async () => defaultOpsPolicyDocument(this.now()) }).get();
  }

  private async stalePolicy() {
    return (await this.policy()).stale;
  }

  private classify(
    agent: Agent,
    heartbeat: string | undefined,
    budgetExhausted: boolean | undefined,
    context: {
      now: number;
      stalePolicy: Parameters<typeof staleLimitFor>[0];
      flatMinutes: number | undefined;
    }
  ): AgentHealth {
    return classifyAgentHealth(
      {
        status: agent.status,
        role: agent.role,
        ...(agent.currentTaskId === undefined ? {} : { currentTaskId: agent.currentTaskId }),
        external: isExternalWorker(agent),
        lastSeenAt: lastSeenAt(agent, heartbeat),
        ...(budgetExhausted === undefined ? {} : { budgetExhausted }),
      },
      {
        now: context.now,
        staleLimitMinutes: staleLimitFor(context.stalePolicy, agent.role, context.flatMinutes),
      }
    );
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
