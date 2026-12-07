import type {
  Agent,
  BudgetStatus,
  TaskCheckoutResult,
} from "../../domain/agent-orchestration-types";
import type { AgentStore } from "../../infrastructure/agent/AgentStore";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import type { ProjectIssueItem } from "../../infrastructure/github/repositories/GitHubProjectItemRepository";
import { Logger } from "../../infrastructure/logger";
import type { AgentBudgetService } from "./AgentBudgetService";
import {
  DEFAULT_STALE_AFTER_MINUTES,
  isAgentStale,
  isExternalWorker,
  lastSeenAt,
  staleThresholdMs,
} from "./AgentStaleness";

/** Board statuses that mean someone already holds the issue. */
const CLAIMED_STATUSES = new Set(["in_progress", "review", "blocked"]);
/** How many best-scored issues an agent tries before it is reported as unassigned. */
const MAX_CHECKOUT_ATTEMPTS = 3;

export type AssignSkipReason =
  | "not_idle"
  | "stale"
  | "budget_exhausted"
  | "no_matching_issue"
  | "checkout_failed"
  | "max_assignments_reached";

export interface SkippedAgent {
  agentId: string;
  agentName: string;
  reason: AssignSkipReason;
  detail: string;
}

export interface Assignment {
  agentId: string;
  agentName: string;
  issueNumber: number;
  issueTitle: string;
  matchScore: number;
  reason: string;
}

export interface SmartAssignOptions {
  projectId: string;
  agentIds?: string[];
  roleFilter?: string;
  maxAssignments?: number;
  staleAfterMinutes?: number;
  /** Plan only: score and report, claim nothing. */
  dryRun?: boolean;
  /** Issue numbers to treat as unclaimed (a dry-run rebalance passes the claims it would reclaim). */
  releasedIssueNumbers?: ReadonlySet<number>;
}

export interface SmartAssignResult {
  success: boolean;
  dryRun: boolean;
  totalAssigned: number;
  totalIdleAgents: number;
  totalOpenIssues: number;
  /** Open issues already claimed by an agent and therefore not offered. */
  totalClaimedIssues: number;
  assignments: Assignment[];
  skippedAgents: SkippedAgent[];
  message: string;
}

export interface StaleClaim {
  agentId: string;
  taskId: string;
  title?: string;
  heartbeatAgeMinutes?: number;
  lastProgress?: number;
}

export interface RebalanceResult {
  success: boolean;
  dryRun: boolean;
  staleAfterMinutes: number;
  reclaimed: number;
  reclaimedTasks: StaleClaim[];
  assigned: number;
  assignments: Assignment[];
  totalIdleAgents: number;
  totalOpenIssues: number;
  skippedAgents: SkippedAgent[];
  /** A stage that failed; the other stage's result is still reported. */
  stageErrors: Array<{ stage: "reclaim" | "assign"; error: string }>;
  message: string;
}

/** The checkout/reclaim surface this service needs from TaskCheckoutService. */
export interface AssignmentCheckout {
  checkoutTask(
    agentId: string,
    options: { projectId: string; issueNumber: number }
  ): Promise<TaskCheckoutResult>;
  reclaimStaleTasks(
    staleAfterMinutes: number,
    options?: { dryRun?: boolean }
  ): Promise<{ reclaimed: number; details: StaleClaim[] }>;
}

function isClaimed(issue: ProjectIssueItem, released?: ReadonlySet<number>): boolean {
  if (released?.has(issue.number)) return false;
  return Boolean(issue.claimedBy) || CLAIMED_STATUSES.has(issue.agentStatus ?? "");
}

function scoreIssue(
  agent: Agent,
  issue: ProjectIssueItem,
  budget: BudgetStatus | undefined
): { score: number; reason: string } {
  const labels = issue.labels;
  const title = issue.title.toLowerCase();
  let score = 0;
  const reasons: string[] = [];

  for (const cap of agent.capabilities) {
    const capLower = cap.toLowerCase();
    if (labels.some((l) => l.toLowerCase().includes(capLower))) {
      score += 3;
      reasons.push(`label:${cap}`);
    }
    if (title.includes(capLower)) {
      score += 2;
      reasons.push(`title:${cap}`);
    }
  }

  if (agent.role === "engineer" && !labels.includes("review")) score += 1;
  if (agent.role === "reviewer" && labels.includes("review")) score += 3;
  if (agent.role === "qa" && (labels.includes("testing") || labels.includes("qa"))) score += 3;
  // Budget-aware: prefer cheaper tasks for low-budget agents.
  if (budget && budget.usagePercent > 70) score -= 1;

  return { score, reason: reasons.length > 0 ? reasons.join(", ") : "general assignment" };
}

/**
 * Capability-matched, budget-aware assignment and the reclaim-then-assign
 * rebalance. Every agent or issue that is passed over is reported with a
 * reason, so an orchestrator can tell "no work" from "nobody can take it".
 */
export class AgentAssignmentService {
  private readonly logger = Logger.getInstance();

  constructor(
    private readonly factory: GitHubRepositoryFactory,
    private readonly store: Pick<AgentStore, "listAgents">,
    private readonly budgets: Pick<AgentBudgetService, "getBudgetStatus">,
    private readonly checkout: AssignmentCheckout
  ) {}

  async smartAssign(options: SmartAssignOptions): Promise<SmartAssignResult> {
    const dryRun = options.dryRun === true;
    const staleMs = staleThresholdMs(options.staleAfterMinutes);
    const now = Date.now();
    const skippedAgents: SkippedAgent[] = [];

    const registry = await this.store.listAgents();
    const eligible: Agent[] = [];
    for (const agent of registry) {
      if (options.agentIds && !options.agentIds.includes(agent.id)) continue;
      if (options.roleFilter && agent.role !== options.roleFilter) continue;
      const skip = (reason: AssignSkipReason, detail: string) =>
        skippedAgents.push({ agentId: agent.id, agentName: agent.name, reason, detail });
      if (isExternalWorker(agent)) {
        skip(
          "not_idle",
          `external worker (${agent.metadata?.external}) is assigned through GitHub`
        );
      } else if (agent.status !== "idle") {
        skip("not_idle", `status is ${agent.status}`);
      } else if (isAgentStale(agent, now, staleMs)) {
        skip("stale", `last heard from ${lastSeenAt(agent)}, older than the stale window`);
      } else {
        eligible.push(agent);
      }
    }

    const items = await this.factory
      .createProjectItemRepository()
      .listAllIssueItems(options.projectId);
    const open = items.filter((i) => i.state === "OPEN");
    const offered = open.filter((i) => !isClaimed(i, options.releasedIssueNumbers));
    const claimedCount = open.length - offered.length;

    const assignments: Assignment[] = [];
    const taken = new Set<number>();
    const maxAssignments = options.maxAssignments ?? eligible.length;

    for (const agent of eligible) {
      if (assignments.length >= maxAssignments) {
        skippedAgents.push({
          agentId: agent.id,
          agentName: agent.name,
          reason: "max_assignments_reached",
          detail: `maxAssignments=${maxAssignments}`,
        });
        continue;
      }
      const skip = (reason: AssignSkipReason, detail: string) =>
        skippedAgents.push({ agentId: agent.id, agentName: agent.name, reason, detail });

      let budget: BudgetStatus | undefined;
      try {
        budget = await this.budgets.getBudgetStatus(agent.id);
      } catch (error) {
        this.logger.debug("smart_assign: budget status unavailable", { agentId: agent.id, error });
      }
      if (budget?.isExhausted) {
        skip("budget_exhausted", "token budget exhausted");
        continue;
      }

      const ranked = offered
        .filter((i) => !taken.has(i.number))
        .map((issue) => ({ issue, ...scoreIssue(agent, issue, budget) }))
        .filter((c) => c.score > 0)
        .sort((a, b) => b.score - a.score);
      if (ranked.length === 0) {
        skip(
          "no_matching_issue",
          offered.length === 0
            ? "no unclaimed open issues on the project"
            : "no unclaimed issue matches its role or capabilities (add a capability or label the issues)"
        );
        continue;
      }

      let assigned = false;
      let lastFailure = "";
      for (const candidate of ranked.slice(0, dryRun ? 1 : MAX_CHECKOUT_ATTEMPTS)) {
        if (!dryRun) {
          try {
            const result = await this.checkout.checkoutTask(agent.id, {
              projectId: options.projectId,
              issueNumber: candidate.issue.number,
            });
            if (!result.success) {
              lastFailure = `#${candidate.issue.number}: ${result.message}`;
              continue;
            }
          } catch (error) {
            lastFailure = `#${candidate.issue.number}: ${error instanceof Error ? error.message : String(error)}`;
            this.logger.warn("smart_assign: checkout threw", { agentId: agent.id, error });
            continue;
          }
        }
        assignments.push({
          agentId: agent.id,
          agentName: agent.name,
          issueNumber: candidate.issue.number,
          issueTitle: candidate.issue.title,
          matchScore: candidate.score,
          reason: candidate.reason,
        });
        taken.add(candidate.issue.number);
        assigned = true;
        break;
      }
      if (!assigned) skip("checkout_failed", lastFailure);
    }

    const message =
      assignments.length > 0
        ? `${dryRun ? "Would assign" : "Assigned"} ${assignments.length} task(s)`
        : eligible.length === 0
          ? "No eligible idle agents; see skippedAgents for why each agent was passed over"
          : offered.length === 0
            ? `No unclaimed open issues (${claimedCount} open issue(s) already claimed)`
            : "No assignment made; see skippedAgents for why each agent was passed over";

    return {
      success: assignments.length > 0,
      dryRun,
      totalAssigned: dryRun ? 0 : assignments.length,
      totalIdleAgents: eligible.length,
      totalOpenIssues: open.length,
      totalClaimedIssues: claimedCount,
      assignments,
      skippedAgents,
      message,
    };
  }

  /**
   * Reclaim stale claims, then hand the freed work (and any other unclaimed
   * work) to idle agents. `dryRun` previews both stages without writing.
   */
  async rebalance(options: {
    projectId: string;
    staleAfterMinutes?: number;
    agentIds?: string[];
    roleFilter?: string;
    maxAssignments?: number;
    dryRun?: boolean;
  }): Promise<RebalanceResult> {
    const dryRun = options.dryRun === true;
    const staleAfterMinutes = options.staleAfterMinutes ?? DEFAULT_STALE_AFTER_MINUTES;
    const stageErrors: RebalanceResult["stageErrors"] = [];

    let reclaimedTasks: StaleClaim[] = [];
    try {
      // On a dry run `details` lists what a real sweep would reclaim.
      reclaimedTasks = (await this.checkout.reclaimStaleTasks(staleAfterMinutes, { dryRun }))
        .details;
    } catch (error) {
      stageErrors.push({
        stage: "reclaim",
        error: error instanceof Error ? error.message : String(error),
      });
    }

    let assign: SmartAssignResult | undefined;
    try {
      assign = await this.smartAssign({
        projectId: options.projectId,
        agentIds: options.agentIds,
        roleFilter: options.roleFilter,
        maxAssignments: options.maxAssignments,
        staleAfterMinutes,
        dryRun,
        releasedIssueNumbers: dryRun
          ? new Set(reclaimedTasks.map((t) => Number.parseInt(t.taskId, 10)))
          : undefined,
      });
    } catch (error) {
      stageErrors.push({
        stage: "assign",
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const verb = dryRun ? "Would reclaim" : "Reclaimed";
    return {
      success: stageErrors.length === 0,
      dryRun,
      staleAfterMinutes,
      reclaimed: reclaimedTasks.length,
      reclaimedTasks,
      assigned: assign?.totalAssigned ?? 0,
      assignments: assign?.assignments ?? [],
      totalIdleAgents: assign?.totalIdleAgents ?? 0,
      totalOpenIssues: assign?.totalOpenIssues ?? 0,
      skippedAgents: assign?.skippedAgents ?? [],
      stageErrors,
      message: `${verb} ${reclaimedTasks.length} stale task(s); ${dryRun ? `would assign ${assign?.assignments.length ?? 0}` : `assigned ${assign?.totalAssigned ?? 0}`} task(s).${stageErrors.length > 0 ? ` Failed stage(s): ${stageErrors.map((e) => `${e.stage} (${e.error})`).join("; ")}.` : ""}`,
    };
  }
}
