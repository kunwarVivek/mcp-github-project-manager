import {
  BACKLOG_PROBLEMS,
  type BacklogEntry,
  type BacklogHealthBrief,
  buildBacklogHealth,
} from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import { countOf } from "../../domain/text";
import { notReadyReason, snapshotCaveats } from "./helpers";
import { envelope, refOfItem } from "./shared";
import type { BriefDeps } from "./types";

export const BACKLOG_STALE_DAYS = 30;

const PROBLEM_REASON = {
  unprioritized: "has no priority",
  unestimated: "has no estimate",
  stale: `has not been touched for ${BACKLOG_STALE_DAYS}+ days`,
  orphaned: "belongs to no milestone, sprint or parent",
} as const;

/**
 * The open work nobody has started (unclaimed, not in review, not done; blocked work counts):
 * how much of it lacks a priority or an estimate, went stale, or is attached to nothing.
 * PRD issues are not backlog work and are left out.
 */
export async function backlogHealth(
  deps: BriefDeps,
  projectId: string
): Promise<BacklogHealthBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const prdNumbers = new Set((snapshot.prds ?? []).map((p) => p.number));
  const entries: BacklogEntry[] = snapshot.items
    .filter((i) => {
      const reason = notReadyReason(i);
      return (
        (reason === undefined || reason === "blocked") &&
        !prdNumbers.has(i.number) &&
        !i.labels.some((l) => l.toLowerCase() === "prd")
      );
    })
    .map((i) => ({
      ref: refOfItem(i),
      ...(i.priority !== undefined ? { priority: i.priority } : {}),
      ...((i.points ?? i.estimate) !== undefined ? { estimate: i.points ?? i.estimate } : {}),
      updatedAt: i.updatedAt,
      attached:
        i.milestoneNumber !== undefined || i.sprint !== undefined || i.parentNumber !== undefined,
    }));
  const health = buildBacklogHealth(entries, now, { staleDays: BACKLOG_STALE_DAYS });

  const caveats = snapshotCaveats(snapshot);
  if (snapshot.meta.truncation.items) {
    caveats.push("The item list was capped: every count is a lower bound.");
  }
  const nextActions: NextAction[] = [];
  for (const problem of BACKLOG_PROBLEMS) {
    const first = health.top[problem][0];
    if (first === undefined) continue;
    nextActions.push({
      tool: "manage_issues",
      args: { action: "get", issueId: String(first.number) },
      effect: "read",
      reason: `${countOf(health.counts[problem], "backlog item")} ${PROBLEM_REASON[problem]}; #${first.number} has waited longest.`,
    });
  }
  return { ...envelope(snapshot, now, caveats, nextActions), ...health };
}
