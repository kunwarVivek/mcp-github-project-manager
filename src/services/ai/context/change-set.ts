import type { ActionFailure } from "../../../domain/contract";

/**
 * Preview-by-default for every AI writer (bead e80.8).
 *
 * An AI service that can change GitHub returns a {@link ChangeSet}. Unless the
 * caller passed `apply: true` the set is a `preview`: every proposed change is
 * listed and nothing was written. With `apply: true` each change is executed and
 * lands in `applied` or, if its write failed, in `failures` (never both, never
 * a silent success).
 *
 * `apply` is the single flag name; the old `autoApply` / `autoCreate` no longer
 * exist in the services.
 */

export type ChangeOp =
  | "update_issue"
  | "create_issue"
  | "create_label"
  | "update_issue_body"
  | "add_comment"
  | "create_milestone"
  | "assign_milestone";

export interface ProposedChange {
  op: ChangeOp;
  /** What the change touches: `issue:42`, `milestone:Foundation`, `prd:new`. */
  target: string;
  /** One line a human can approve or reject. */
  summary: string;
  /** The fields the change sets. */
  patch: Record<string, unknown>;
}

export interface ChangeSet {
  mode: "preview" | "applied";
  /** Everything the AI proposes, in both modes. */
  proposed: ProposedChange[];
  /** Changes that were written (empty in preview). */
  applied: ProposedChange[];
  /** Changes whose write failed (empty in preview). */
  failures: ActionFailure[];
}

/** `apply` is opt-in: only the literal `true` writes. */
export function shouldApply(apply: boolean | undefined): boolean {
  return apply === true;
}

export function newChangeSet(apply: boolean | undefined, proposed: ProposedChange[]): ChangeSet {
  return { mode: shouldApply(apply) ? "applied" : "preview", proposed, applied: [], failures: [] };
}

/**
 * Execute a proposed change, recording it as applied or failed.
 * Returns whether the write succeeded.
 */
export async function runChange(
  set: ChangeSet,
  change: ProposedChange,
  write: () => Promise<unknown>
): Promise<boolean> {
  try {
    await write();
    set.applied.push(change);
    return true;
  } catch (error) {
    set.failures.push({
      target: change.target,
      reason: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
