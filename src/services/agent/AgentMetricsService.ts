import type {
  AgentMetricEntry,
  AgentMetrics,
  WorkProduct,
} from "../../domain/agent-orchestration-types";
import { DEFAULT_HEARTBEAT_TIMEOUT_MINUTES } from "../../domain/agent-orchestration-types";
import type { AgentStore } from "../../infrastructure/agent/AgentStore";
import { ItemHeartbeatStore } from "../../infrastructure/agent/ItemHeartbeatStore";
import { WorkProductStore } from "../../infrastructure/agent/WorkProductStore";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import { safeCall } from "../utils/safeCall";
import { AgentHeartbeatResolver } from "./AgentHeartbeatResolver";
import { isAgentStale, isBudgetExhausted, staleThresholdMs } from "./AgentStaleness";

/**
 * Computes agent orchestration metrics: throughput, cycle time, budget burn,
 * and staleness — both aggregate and per-agent.
 *
 * Pure aggregation over AgentStore (agent records) and WorkProductStore
 * (completed work products → cycle time estimation). No new state is written.
 */
export class AgentMetricsService {
  private readonly factory: GitHubRepositoryFactory;
  private readonly agentStore: AgentStore;
  private readonly heartbeatResolver: AgentHeartbeatResolver;

  private static readonly CACHE_TTL_MS = 5 * 60_000; // 5 minutes
  private workProductCache: {
    data: {
      completedByAgent: Map<string, number>;
      completedTodayByAgent: Map<string, number>;
      cycleTimesByAgent: Map<string, number[]>;
      isTruncated: boolean;
    } | null;
    fetchedAt: number;
  } = { data: null, fetchedAt: 0 };

  constructor(
    factory: GitHubRepositoryFactory,
    agentStore: AgentStore,
    _workProductStore: WorkProductStore
  ) {
    this.factory = factory;
    this.agentStore = agentStore;
    this.heartbeatResolver = new AgentHeartbeatResolver(new ItemHeartbeatStore(factory));
  }

  /** Compute aggregate + per-agent metrics. */
  async getMetrics(
    staleAfterMinutes: number = DEFAULT_HEARTBEAT_TIMEOUT_MINUTES
  ): Promise<AgentMetrics> {
    return safeCall(async () => {
      const agents = await this.agentStore.listAgents();
      const now = Date.now();
      const staleMs = staleThresholdMs(staleAfterMinutes);

      // Gather work products per agent. Cycle time is claim → submission, read
      // from the claim time each work product recorded when it was submitted.
      // A single bounded comment scan collects products for ALL agents at once
      // (no per-agent re-scan of the repo).
      const { completedByAgent, completedTodayByAgent, cycleTimesByAgent, isTruncated } =
        await this.collectAllAgentWorkProducts();

      // Working agents beat onto their claimed item, idle ones into the registry.
      const heartbeats = await this.heartbeatResolver.resolve(agents);
      let totalTasksInProgress = 0;
      let totalTasksCompleted = 0;
      let totalTokensBudget = 0;
      let totalTokensUsed = 0;
      let staleAgents = 0;
      let budgetExhaustedAgents = 0;
      let activeAgents = 0;

      const entries: AgentMetricEntry[] = agents.map((agent) => {
        const latest = heartbeats.get(agent.id)?.lastHeartbeat;
        const isStale = isAgentStale(agent, now, staleMs, latest);
        const budget = agent.budget;
        const isExhausted = isBudgetExhausted(agent);

        const completed = completedByAgent.get(agent.id) ?? 0;
        const durations = cycleTimesByAgent.get(agent.id) ?? [];
        // Only work products that recorded a claim time contribute; products
        // from before claim times were stamped are left out, never guessed.
        const avgCycle =
          durations.length > 0
            ? Math.round(durations.reduce((s, d) => s + d, 0) / durations.length / 60_000)
            : undefined;

        const budgetUsagePercent =
          budget && budget.totalTokens > 0
            ? Math.round((budget.usedTokens / budget.totalTokens) * 1000) / 10
            : 0;

        if (agent.currentTaskId) totalTasksInProgress++;
        totalTasksCompleted += completed;
        if (budget) {
          totalTokensBudget += budget.totalTokens;
          totalTokensUsed += budget.usedTokens;
        }
        if (isStale) staleAgents++;
        if (isExhausted) budgetExhaustedAgents++;
        if (agent.status !== "offline" && agent.status !== "budget_exhausted") activeAgents++;

        return {
          agentId: agent.id,
          agentName: agent.name,
          role: agent.role,
          status: agent.status,
          tasksCompleted: completed,
          completedToday: completedTodayByAgent.get(agent.id) ?? 0,
          tasksInProgress: agent.currentTaskId ? 1 : 0,
          currentTaskId: agent.currentTaskId,
          currentTaskTitle: agent.currentTaskTitle,
          budgetUsagePercent,
          isStale,
          averageCycleTimeMinutes: avgCycle,
        };
      });

      return {
        generatedAt: new Date().toISOString(),
        totalAgents: agents.length,
        activeAgents,
        staleAgents,
        budgetExhaustedAgents,
        totalTasksInProgress,
        totalTasksCompleted,
        totalTokensBudget,
        totalTokensUsed,
        overallBudgetUsagePercent:
          totalTokensBudget > 0 ? Math.round((totalTokensUsed / totalTokensBudget) * 1000) / 10 : 0,
        agents: entries,
        isTruncated,
      };
    });
  }

  /** Work products each agent submitted since 00:00 UTC today (same scan window as `getMetrics`). */
  async getCompletedToday(): Promise<Map<string, number>> {
    return (await this.collectAllAgentWorkProducts()).completedTodayByAgent;
  }

  /** Clear the work-product cache (useful for testing). */
  clearCache(): void {
    this.workProductCache = { data: null, fetchedAt: 0 };
  }

  /**
   * Best-effort: collect work products for ALL agents from a single
   * repo-wide issue-comment search (newest 100 comments), bucketed by
   * agent. Replaces the prior N+1 pattern (list issues, then re-scan
   * every issue's comments) with one API call.
   */
  private async collectAllAgentWorkProducts(): Promise<{
    completedByAgent: Map<string, number>;
    completedTodayByAgent: Map<string, number>;
    cycleTimesByAgent: Map<string, number[]>;
    isTruncated: boolean;
  }> {
    const now = Date.now();
    if (
      this.workProductCache.data &&
      now - this.workProductCache.fetchedAt < AgentMetricsService.CACHE_TTL_MS
    ) {
      return this.workProductCache.data;
    }

    const config = this.factory.getConfig();
    const octokit = this.factory.getOctokit();
    const productsByAgent = new Map<string, WorkProduct[]>();
    let isTruncated = false;

    try {
      // Single repo-wide search for work-product comments, in place of
      // listing issues then re-scanning each issue's comments (N+1).
      const { data: comments } = await octokit.rest.issues.listCommentsForRepo({
        owner: config.owner,
        repo: config.repo,
        per_page: 100,
        sort: "created",
        direction: "desc",
      });

      // A full page means older work-product comments may exist beyond
      // what we fetched — flag the result as approximate.
      isTruncated = comments.length >= 100;

      for (const comment of comments) {
        const body = comment.body;
        if (!body) continue;
        // Work products are submitted on task issues, not PR conversations.
        if (comment.html_url?.includes("/pull/")) continue;

        const product = WorkProductStore.parseCommentBody(body);
        if (!product?.agentId) continue;

        const bucket = productsByAgent.get(product.agentId) ?? [];
        bucket.push(product);
        productsByAgent.set(product.agentId, bucket);
      }
    } catch {
      /* metrics are best-effort */
    }

    const startOfTodayUtc = new Date(now);
    startOfTodayUtc.setUTCHours(0, 0, 0, 0);

    const completedByAgent = new Map<string, number>();
    const completedTodayByAgent = new Map<string, number>();
    const cycleTimesByAgent = new Map<string, number[]>();
    for (const [agentId, products] of productsByAgent) {
      completedByAgent.set(agentId, products.length);
      completedTodayByAgent.set(
        agentId,
        products.filter((p) => new Date(p.submittedAt).getTime() >= startOfTodayUtc.getTime())
          .length
      );
      const durations = products
        .map((p) =>
          p.claimedAt ? new Date(p.submittedAt).getTime() - new Date(p.claimedAt).getTime() : null
        )
        .filter((d): d is number => d != null && Number.isFinite(d) && d >= 0)
        .slice(0, 50);
      if (durations.length > 0) {
        cycleTimesByAgent.set(agentId, durations);
      }
    }

    const result = { completedByAgent, completedTodayByAgent, cycleTimesByAgent, isTruncated };
    this.workProductCache = { data: result, fetchedAt: Date.now() };
    return result;
  }
}
