import {
  type Agent,
  type AgentOperationalStatus,
  type AgentTaskStatus,
  MAX_AGENT_HIERARCHY_DEPTH,
  type TaskRefusalCode,
} from "./agent-orchestration-types";

/**
 * The claim state machine: what a task claim can be and which moves are legal.
 *
 * Pure rules, no I/O. The task lifecycle seams (`ClaimLifecycle`, `ReviewWorkflow`,
 * `StaleReaper`) derive every board status, agent status and refusal from here, so
 * a rule lives in one place and the writers cannot drift apart.
 *
 * Two state spaces move together:
 * - the task (board `agent_status`): unclaimed, in_progress, blocked, review, completed;
 * - the agent (registry `status`): idle, working, blocked, needs_review, offline,
 *   budget_exhausted.
 *
 * Budget exhaustion is NOT a state of the claim. It is read from the budget counters
 * ({@link isBudgetSpent}-style) and only ever decides whether an agent may START work;
 * it never rewrites a review in flight (AG-05).
 */

/** The state of a task's claim, as the board's `agent_status` shows it. */
export type ClaimState = AgentTaskStatus;

/** What happens to a claim. */
export type ClaimEvent =
  /** A worker takes an unclaimed task. */
  | "checkout"
  /** A reviewer takes a task awaiting review; the task stays in review. */
  | "checkout_review"
  /** A heartbeat reports a blocker. */
  | "block"
  /** A working heartbeat after a blocker. */
  | "unblock"
  /** The holder hands the task over for review. */
  | "submit"
  /** The submitter takes the submission back. */
  | "withdraw"
  /** A different agent approves: the task is done. */
  | "approve"
  /** A different agent rejects: the task returns to the pool. */
  | "reject"
  /** The holder gives the task back. */
  | "release"
  /** The reaper takes a silent holder's claim. */
  | "reclaim"
  /** The holder completes the task (only when no review is required). */
  | "complete";

const TRANSITIONS: Readonly<Record<ClaimState, Partial<Record<ClaimEvent, ClaimState>>>> = {
  unclaimed: { checkout: "in_progress" },
  in_progress: {
    block: "blocked",
    submit: "review",
    release: "unclaimed",
    reclaim: "unclaimed",
    complete: "completed",
  },
  blocked: {
    unblock: "in_progress",
    submit: "review",
    release: "unclaimed",
    reclaim: "unclaimed",
    complete: "completed",
  },
  review: {
    // A reviewer's claim leaves the task in review; releasing it hands it back to the queue.
    checkout_review: "review",
    release: "review",
    reclaim: "review",
    withdraw: "in_progress",
    approve: "completed",
    reject: "unclaimed",
  },
  completed: {},
};

/** The state `event` leads to from `from`, or `undefined` when the move is illegal. */
export function claimTransition(from: ClaimState, event: ClaimEvent): ClaimState | undefined {
  return TRANSITIONS[from][event];
}

/** Whether `event` may happen to a claim in `from`. */
export function canTransition(from: ClaimState, event: ClaimEvent): boolean {
  return claimTransition(from, event) !== undefined;
}

/** The board state a status string denotes; an absent or unknown status is `unclaimed`. */
export function claimStateOf(boardStatus: string | undefined): ClaimState {
  switch (boardStatus) {
    case "in_progress":
    case "blocked":
    case "review":
    case "completed":
      return boardStatus;
    default:
      return "unclaimed";
  }
}

// ---------------------------------------------------------------------------
// Agent status
// ---------------------------------------------------------------------------

/** Token counters of a budget, as far as the rules need them. */
export interface BudgetCounters {
  totalTokens: number;
  usedTokens?: number;
  meteredTokens?: number;
  reportedTokens?: number;
  hardStop?: boolean;
}

/** Tokens spent: the metered + reported split when present, else the legacy single counter. */
export function spentTokens(budget: BudgetCounters): number {
  const split = (budget.meteredTokens ?? 0) + (budget.reportedTokens ?? 0);
  return budget.meteredTokens != null || budget.reportedTokens != null
    ? split
    : (budget.usedTokens ?? 0);
}

/** A hard-stop budget with no tokens left. `hardStop` defaults to true; no budget is never spent. */
export function budgetIsSpent(budget: BudgetCounters | undefined): boolean {
  return (
    budget !== undefined && budget.hardStop !== false && spentTokens(budget) >= budget.totalTokens
  );
}

/**
 * The registry status that follows from the agent's budget.
 *
 * `budget_exhausted` exactly while a hard stop is reached. A task in review keeps
 * `needs_review`: exhaustion is a separate fact read from the counters, and
 * overwriting the review state would make the submitted task reclaimable and lose its
 * rework reservation (AG-05). When the stop is no longer reached the status the agent
 * had before it ran out comes back: `working` while it holds a task, else `idle`.
 */
export function agentStatusForBudget(
  agent: Pick<Agent, "status" | "currentTaskId">,
  budget: BudgetCounters
): AgentOperationalStatus {
  if (agent.status === "needs_review") return agent.status;
  if (budgetIsSpent(budget)) return "budget_exhausted";
  if (agent.status !== "budget_exhausted") return agent.status;
  return agent.currentTaskId ? "working" : "idle";
}

/**
 * The status an agent returns to when its task ends (release, completion, verdict,
 * withdrawal of the claim). An exhausted budget survives: only a budget change clears it.
 */
export function agentStatusAfterTaskEnds(
  agent: Pick<Agent, "status" | "budget">
): AgentOperationalStatus {
  return agent.status === "budget_exhausted" || budgetIsSpent(agent.budget)
    ? "budget_exhausted"
    : "idle";
}

/** The status a reclaimed (silent) holder gets: offline, unless its budget is spent. */
export function agentStatusAfterReclaim(
  agent: Pick<Agent, "status" | "budget">
): AgentOperationalStatus {
  return agent.status === "budget_exhausted" || budgetIsSpent(agent.budget)
    ? "budget_exhausted"
    : "offline";
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

/** A refusal: a stable code plus what the caller can do about it. */
export interface Refusal {
  code: TaskRefusalCode;
  message: string;
}

/**
 * Whether `agent` (as stored NOW, inside the atomic commit) may take `taskId`.
 *
 * Checked on the FRESH record, not on the one read seconds earlier: a parallel
 * checkout of the same agent (an orchestrator retry, `smart_assign` racing a worker)
 * and a debit that landed since the gate both change the answer (AG-03, AG-04).
 */
export function checkoutRefusal(
  agent: Pick<Agent, "id" | "currentTaskId" | "currentTaskTitle" | "budget">,
  taskId: string,
  budgetOwnerBudget: BudgetCounters | undefined = agent.budget
): Refusal | undefined {
  if (agent.currentTaskId !== undefined && agent.currentTaskId !== taskId) {
    return {
      code: "TASK_ALREADY_HELD",
      message:
        `Agent ${agent.id} already holds task ${agent.currentTaskId}` +
        `${agent.currentTaskTitle ? ` (${agent.currentTaskTitle})` : ""}: ` +
        `release_task or complete_task it before claiming another.`,
    };
  }
  if (budgetIsSpent(budgetOwnerBudget)) {
    return {
      code: "BUDGET_EXHAUSTED",
      message: `Agent ${agent.id} has an exhausted budget: raise or reset it before checking out more work.`,
    };
  }
  return undefined;
}

/** `agent` and every agent above and below it in the subagent tree. */
export function agentLineage(agentId: string, agents: readonly Agent[]): Set<string> {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const lineage = new Set<string>([agentId]);

  let current = byId.get(agentId);
  for (let hops = 0; hops < MAX_AGENT_HIERARCHY_DEPTH && current?.parentAgentId; hops++) {
    if (lineage.has(current.parentAgentId)) break;
    lineage.add(current.parentAgentId);
    current = byId.get(current.parentAgentId);
  }

  // Descendants: breadth-first over the parent links (cycle-safe through the set).
  const queue = [agentId];
  for (let i = 0; i < queue.length; i++) {
    for (const agent of agents) {
      if (agent.parentAgentId === queue[i] && !lineage.has(agent.id)) {
        lineage.add(agent.id);
        queue.push(agent.id);
      }
    }
  }
  return lineage;
}

/**
 * Why `reviewerId` may not give a verdict on a task submitted by `submitterIds`, or
 * `undefined` when it may. A reviewer that is the submitter, an ancestor of it or a
 * descendant of it (its own subagent tree) is reviewing its own work (AG-07).
 */
export function selfReviewRefusal(
  reviewerId: string,
  submitterIds: readonly string[],
  agents: readonly Agent[],
  taskId: string
): Refusal | undefined {
  for (const submitterId of submitterIds) {
    if (agentLineage(submitterId, agents).has(reviewerId)) {
      return {
        code: "SELF_REVIEW",
        message:
          reviewerId === submitterId
            ? `Agent ${reviewerId} submitted task ${taskId} and cannot review its own work; a different agent must approve or reject it.`
            : `Agent ${reviewerId} is in the subagent tree of ${submitterId}, which submitted task ${taskId}: ` +
              `a reviewer outside that tree must approve or reject it.`,
      };
    }
  }
  return undefined;
}

/**
 * A registry claim whose holder no longer holds it: the holder is gone, or its task
 * pointer names another task. Claim and pointer are ONE commit, so such a claim is an
 * orphan by construction and nobody could ever release it.
 */
export function isOrphanClaim(
  claim: { issueNumber: number },
  holder: Pick<Agent, "currentTaskId"> | undefined
): boolean {
  return holder?.currentTaskId !== String(claim.issueNumber);
}

/**
 * A silent holder's task may be reclaimed. A submission in review is never reclaimable:
 * the submitter has no heartbeat to send, and un-claiming it would unqueue the review.
 */
export function reclaimable(agent: Pick<Agent, "status" | "currentTaskId">): boolean {
  return agent.currentTaskId !== undefined && agent.status !== "needs_review";
}

/** A claim lost to somebody else: the registry claim or a board `agent_claimed_by` names another agent. */
export class ClaimLostError extends Error {
  readonly issueNumber: number;
  readonly holder: string;

  constructor(issueNumber: number, holder: string) {
    super(`Task #${issueNumber} is held by ${holder}, not by the acting agent`);
    this.name = "ClaimLostError";
    this.issueNumber = issueNumber;
    this.holder = holder;
  }
}
