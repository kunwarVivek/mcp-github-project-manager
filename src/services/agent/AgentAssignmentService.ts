import type {
  Agent,
  BudgetStatus,
  TaskCheckoutResult,
} from "../../domain/agent-orchestration-types";
import {
  defaultOpsPolicyDocument,
  type OpsPolicyProvider,
  staleMinutesFor,
} from "../../domain/policy";
import { countOf, plural } from "../../domain/text";
import type { AgentStore } from "../../infrastructure/agent/AgentStore";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import type { ProjectIssueItem } from "../../infrastructure/github/repositories/GitHubProjectItemRepository";
import { Logger } from "../../infrastructure/logger";
import type { AgentBudgetService } from "./AgentBudgetService";
import { isAgentStale, isExternalWorker, lastSeenAt } from "./AgentStaleness";
import { isWorkContainer } from "./ClaimableWork";
import { tasksReservedForOthers } from "./ClaimPool";
import { labelPriorityScore } from "./priority";
import { hasOpenBlocker } from "./TaskBlockers";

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

/** An open issue that was not offered to any agent, and why. */
export interface SkippedIssue {
  issueNumber: number;
  issueTitle: string;
  /**
   * `blocked`: an open blocker; `not_claimable`: the board does not offer it (for example it is in review);
   * `container`: an epic/PRD or an issue with open sub-issues, whose sub-issues are the work.
   */
  reason: "blocked" | "not_claimable" | "container";
  detail: string;
}

export interface SmartAssignOptions {
  projectId: string;
  agentIds?: string[];
  roleFilter?: string;
  maxAssignments?: number;
  /** A flat stale limit for every agent; omitted, each agent is judged against its role's limit in the team policy. */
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
  /** Unclaimed open issues that were not offered (blocked, not claimable) and why. */
  skippedIssues: SkippedIssue[];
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
    staleAfterMinutes: number | undefined,
    options?: { dryRun?: boolean }
  ): Promise<{ reclaimed: number; details: StaleClaim[] }>;
}

function isClaimed(issue: ProjectIssueItem, released?: ReadonlySet<number>): boolean {
  if (released?.has(issue.number)) return false;
  return Boolean(issue.claimedBy) || CLAIMED_STATUSES.has(issue.agentStatus ?? "");
}

/** `labelPriorityScore` value -> the name shown in a match reason. */
const PRIORITY_NAMES: Record<number, string> = { 1: "low", 2: "medium", 3: "high", 4: "critical" };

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
  // Urgent work outranks equally fitting work, and is offered even when no label fits.
  const priority = labelPriorityScore(labels);
  if (priority > 0) {
    score += priority;
    reasons.push(`priority:${PRIORITY_NAMES[priority]}`);
  }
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
    private readonly checkout: AssignmentCheckout,
    private readonly policy: OpsPolicyProvider = {
      get: async () => defaultOpsPolicyDocument(new Date()),
    }
  ) {}

  async smartAssign(options: SmartAssignOptions): Promise<SmartAssignResult> {
    const dryRun = options.dryRun === true;
    const stalePolicy = (await this.policy.get()).stale;
    const staleMsOf = (agent: Agent): number =>
      (options.staleAfterMinutes ?? staleMinutesFor(stalePolicy, agent.role)) * 60_000;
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
      } else if (isAgentStale(agent, now, staleMsOf(agent))) {
        skip("stale", `last heard from ${lastSeenAt(agent)}, older than the stale window`);
      } else {
        eligible.push(agent);
      }
    }

    const items = await this.factory
      .createProjectItemRepository()
      .listAllIssueItems(options.projectId);
    const open = items.filter((i) => i.state === "OPEN");
    const unclaimed = open.filter((i) => !isClaimed(i, options.releasedIssueNumbers));
    const claimedCount = open.length - unclaimed.length;

    // A task with an open blocker is not work yet: never offered, always reported.
    const openNumbers = new Set(open.map((i) => i.number));
    const skippedIssues: SkippedIssue[] = [];
    const offered = unclaimed.filter((issue) => {
      if (
        isWorkContainer({
          labels: issue.labels,
          issueType: issue.issueType,
          openSubIssues: issue.openSubIssues,
        })
      ) {
        skippedIssues.push({
          issueNumber: issue.number,
          issueTitle: issue.title,
          reason: "container",
          detail: "it is an epic/PRD or has open sub-issues: assign one of its sub-issues instead",
        });
        return false;
      }
      if (
        !hasOpenBlocker(
          { body: issue.body, labels: issue.labels, blockedBy: issue.blockedBy },
          openNumbers
        )
      )
        return true;
      skippedIssues.push({
        issueNumber: issue.number,
        issueTitle: issue.title,
        reason: "blocked",
        detail: "it declares a blocker that is still open (finish the blocker first)",
      });
      return false;
    });
    const refused = new Set<number>();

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

      // A rejected task is held for its author while the rework window lasts.
      const heldForOthers = tasksReservedForOthers(registry, agent.id, stalePolicy);
      const scored = offered
        .filter(
          (i) => !taken.has(i.number) && !refused.has(i.number) && !heldForOthers.has(i.number)
        )
        .map((issue) => ({ issue, ...scoreIssue(agent, issue, budget) }))
        .sort((a, b) => b.score - a.score);
      // Anything that fits (a capability, the role, or urgency) is offered first; an agent
      // with nothing that fits still gets the unclaimed work, lowest-ranked, not nothing.
      const fitting = scored.filter((c) => c.score > 0);
      const ranked = fitting.length > 0 ? fitting : scored;
      if (ranked.length === 0) {
        skip(
          "no_matching_issue",
          offered.length === 0
            ? "no unclaimed open issues on the project"
            : "every unclaimed issue was already assigned to another agent or refused"
        );
        continue;
      }

      let assigned = false;
      let lastFailure = "";
      let attempts = 0;
      for (const candidate of ranked) {
        if (attempts >= (dryRun ? 1 : MAX_CHECKOUT_ATTEMPTS)) break;
        if (!dryRun) {
          try {
            const result = await this.checkout.checkoutTask(agent.id, {
              projectId: options.projectId,
              issueNumber: candidate.issue.number,
            });
            if (!result.success) {
              lastFailure = `#${candidate.issue.number}: ${result.message}`;
              if (result.code === "TASK_BLOCKED" || result.code === "TASK_NOT_CLAIMABLE") {
                // The board says nobody can take it: report it, and spare the
                // other agents (and this one's attempts) the same refusal.
                refused.add(candidate.issue.number);
                skippedIssues.push({
                  issueNumber: candidate.issue.number,
                  issueTitle: candidate.issue.title,
                  reason: result.code === "TASK_BLOCKED" ? "blocked" : "not_claimable",
                  detail: result.message,
                });
                continue;
              }
              attempts++;
              continue;
            }
          } catch (error) {
            lastFailure = `#${candidate.issue.number}: ${error instanceof Error ? error.message : String(error)}`;
            this.logger.warn("smart_assign: checkout threw", { agentId: agent.id, error });
            attempts++;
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
        ? `${dryRun ? "Would assign" : "Assigned"} ${countOf(assignments.length, "task")}`
        : eligible.length === 0
          ? "No eligible idle agents; see skippedAgents for why each agent was passed over"
          : offered.length === 0
            ? `No assignable open issues (${claimedCount} already claimed, ${skippedIssues.length} blocked, a container or not claimable)`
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
      skippedIssues,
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
    const staleAfterMinutes =
      options.staleAfterMinutes ?? (await this.policy.get()).stale.defaultMinutes;
    const stageErrors: RebalanceResult["stageErrors"] = [];

    let reclaimedTasks: StaleClaim[] = [];
    try {
      // On a dry run `details` lists what a real sweep would reclaim.
      reclaimedTasks = (
        await this.checkout.reclaimStaleTasks(options.staleAfterMinutes, { dryRun })
      ).details;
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
        staleAfterMinutes: options.staleAfterMinutes,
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
      message: `${verb} ${countOf(reclaimedTasks.length, "stale task")}; ${dryRun ? `would assign ${countOf(assign?.assignments.length ?? 0, "task")}` : `assigned ${countOf(assign?.totalAssigned ?? 0, "task")}`}.${stageErrors.length > 0 ? ` ${plural(stageErrors.length, "Failed stage", "Failed stages")}: ${stageErrors.map((e) => `${e.stage} (${e.error})`).join("; ")}.` : ""}`,
    };
  }
}
