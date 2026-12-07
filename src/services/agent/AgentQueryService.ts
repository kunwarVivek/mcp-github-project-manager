import type {
  Agent,
  AgentActivityEntry,
  AgentOperationalStatus,
  AgentRole,
  BudgetStatus,
  WorkProduct,
} from "../../domain/agent-orchestration-types";
import { type ListResult, makeListResult } from "../../domain/contract";
import { listFromRestPage, restPageFromCursor } from "../../domain/contract/paging";
import type { AgentStore } from "../../infrastructure/agent/AgentStore";
import type { WorkProductStore } from "../../infrastructure/agent/WorkProductStore";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import type { AgentBudgetService } from "./AgentBudgetService";
import type { AgentHeartbeatResolver, ResolvedHeartbeat } from "./AgentHeartbeatResolver";
import { DEFAULT_STALE_AFTER_MINUTES, isAgentStale, staleThresholdMs } from "./AgentStaleness";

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
  caveats: string[];
}

export interface SwarmAgentStatus {
  id: string;
  name: string;
  role: AgentRole;
  status: AgentOperationalStatus;
  currentTask: { id: string; title?: string } | null;
  lastHeartbeat?: string;
  heartbeatAge: string;
  isStale: boolean;
  isBlocked: boolean;
  budget: { usagePercent: number; isWarning: boolean; isExhausted: boolean } | null;
}

export interface SwarmStatus {
  totalAgents: number;
  working: number;
  idle: number;
  blocked: number;
  stale: number;
  exhausted: number;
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

  async activityPage(options: {
    includeOffline: boolean;
    staleAfterMinutes: number;
    limit: number;
    cursor?: string;
  }): Promise<ListResult<AgentActivityEntry>> {
    const registry = await this.deps.store.listAgents();
    const visible = options.includeOffline
      ? registry
      : registry.filter((a) => a.status !== "offline");
    const page = pageOfArray(visible, options);
    if (page.items.length === 0) return { ...page, items: [] };

    const heartbeats = await this.deps.heartbeats.resolve(registry, page.items);
    const completedToday = await this.deps.completedToday();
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
            staleThresholdMs(options.staleAfterMinutes),
            heartbeat?.lastHeartbeat
          ),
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
      caveats,
    };
  }

  /** Fleet dashboard: totals over the whole registry, the agents one page at a time. */
  async swarmStatus(options: {
    staleAfterMinutes: number;
    limit: number;
    cursor?: string;
  }): Promise<SwarmStatus> {
    const agents = await this.deps.store.listAgents();
    const now = this.now().getTime();
    const staleMs = staleThresholdMs(options.staleAfterMinutes);
    // Working agents beat onto their claimed item, idle ones into the registry.
    const heartbeats = await this.deps.heartbeats.resolve(agents);

    const statuses = await Promise.all(
      agents.map(async (agent): Promise<SwarmAgentStatus> => {
        const latest = heartbeats.get(agent.id)?.lastHeartbeat;
        const lastHb = latest ? new Date(latest).getTime() : 0;
        let budget: BudgetStatus | undefined;
        try {
          budget = await this.deps.budgets.getBudgetStatus(agent.id);
        } catch {
          // A budget that cannot be read is reported as null, never as healthy.
        }
        return {
          id: agent.id,
          name: agent.name,
          role: agent.role,
          status: agent.status,
          currentTask: agent.currentTaskId
            ? { id: agent.currentTaskId, title: agent.currentTaskTitle }
            : null,
          lastHeartbeat: latest,
          heartbeatAge: lastHb ? `${Math.round((now - lastHb) / 60000)}m ago` : "never",
          isStale: isAgentStale(agent, now, staleMs, latest),
          isBlocked: agent.status === "blocked",
          budget: budget
            ? {
                usagePercent: budget.usagePercent,
                isWarning: budget.isWarning,
                isExhausted: budget.isExhausted,
              }
            : null,
        };
      })
    );

    return {
      totalAgents: agents.length,
      working: statuses.filter((a) => a.status === "working").length,
      idle: statuses.filter((a) => a.status === "idle").length,
      blocked: statuses.filter((a) => a.isBlocked).length,
      stale: statuses.filter((a) => a.isStale).length,
      exhausted: statuses.filter((a) => a.budget?.isExhausted).length,
      agents: statuses.length === 0 ? makeListResult([]) : pageOfArray(statuses, options),
    };
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
