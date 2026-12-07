/**
 * How a task-pool item (a GitHub issue on the pool project) reads as an A2A task
 * state. This table is the contract of the A2A adapter (ADR "A2A adapter"); it is
 * protocol-neutral so the service layer carries no SDK types.
 */
export type PoolTaskState =
  | "submitted"
  | "working"
  | "input_required"
  | "completed"
  | "canceled"
  | "rejected";

export function isTerminalPoolState(state: PoolTaskState): boolean {
  return state === "completed" || state === "canceled" || state === "rejected";
}

/** Everything the mapping looks at; read from the issue and its project item. */
export interface PoolStateInput {
  issueState: "OPEN" | "CLOSED";
  /** GitHub `Issue.stateReason` (COMPLETED, NOT_PLANNED, DUPLICATE, REOPENED). */
  stateReason?: string | null;
  /** `agent_status` board value; absent = never touched by an agent (unclaimed). */
  agentStatus?: string;
  /** `agent_claimed_by`; non-empty = an agent holds the task. */
  claimedBy?: string;
  /** Newest "Agent Work Rejected" feedback on the issue, if any. */
  reworkFeedback?: string;
}

export interface PoolStateResult {
  state: PoolTaskState;
  /** Human-readable reason, set for the states a client must act on or understand. */
  message?: string;
}

/**
 * - closed as not planned            -> canceled
 * - closed as duplicate              -> rejected (the pool will not do it)
 * - closed otherwise                 -> completed
 * - open, board `completed`          -> completed (completed without closing the issue)
 * - open, board `review`             -> working   (submitted, awaiting a reviewer)
 * - open, board `blocked`            -> input_required (agent is blocked)
 * - open, `in_progress` or claimed   -> working
 * - open, unclaimed after a rejection-> input_required (the reviewer's feedback is the reason)
 * - open, unclaimed                  -> submitted
 */
export function derivePoolState(input: PoolStateInput): PoolStateResult {
  if (input.issueState === "CLOSED") {
    switch (input.stateReason) {
      case "NOT_PLANNED":
        return { state: "canceled", message: "Closed as not planned." };
      case "DUPLICATE":
        return { state: "rejected", message: "Closed as a duplicate of another task." };
      default:
        return { state: "completed" };
    }
  }
  switch (input.agentStatus) {
    case "completed":
      return { state: "completed" };
    case "review":
      return { state: "working", message: "Submitted; awaiting review." };
    case "blocked":
      return { state: "input_required", message: "The agent working on this task is blocked." };
    case "in_progress":
      return { state: "working" };
  }
  if (input.claimedBy) return { state: "working" };
  if (input.reworkFeedback) {
    return { state: "input_required", message: input.reworkFeedback };
  }
  return { state: "submitted" };
}
