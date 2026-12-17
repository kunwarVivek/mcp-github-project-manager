import type { BriefEnvelope, HealthVerdict, IssueRef } from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import { ValidationError } from "../../domain/errors";
import type {
  ProjectSnapshot,
  SnapshotItem,
  SnapshotIteration,
  SnapshotMilestone,
  SnapshotPullRequest,
} from "../../domain/insights/snapshot";
import { ResourceNotFoundError, ResourceType } from "../../domain/resource-types";
import { dayStart, isComplete, MS_PER_DAY } from "./helpers";

const MS_PER_HOUR = 3_600_000;

export const LIST_CAP = 5;

export const VERDICT_RANK: Record<HealthVerdict, number> = {
  off_track: 0,
  at_risk: 1,
  unknown: 2,
  on_track: 3,
  done: 4,
};

export function envelope(
  snapshot: ProjectSnapshot,
  now: Date,
  caveats: string[],
  nextActions: NextAction[]
): BriefEnvelope {
  return {
    generatedAt: now.toISOString(),
    projectId: snapshot.meta.projectId,
    snapshot: {
      takenAt: snapshot.meta.takenAt,
      complete: isComplete(snapshot),
      truncation: snapshot.meta.truncation,
      graphqlCost: snapshot.meta.graphqlCost,
    },
    caveats,
    nextActions,
  };
}

export function requireMilestone(
  snapshot: ProjectSnapshot,
  ref: number | string
): SnapshotMilestone {
  const found = snapshot.milestones.find(
    (m) =>
      m.number === Number(ref) ||
      (typeof ref === "string" && m.title.toLowerCase() === ref.trim().toLowerCase())
  );
  if (found === undefined) {
    const hint = snapshot.meta.truncation.milestones ? " (milestone list was capped)" : "";
    throw new ResourceNotFoundError(ResourceType.MILESTONE, `${ref}${hint}`);
  }
  return found;
}

export function requireIteration(
  snapshot: ProjectSnapshot,
  now: Date,
  sprintId?: string
): SnapshotIteration {
  if (sprintId !== undefined) {
    const found = snapshot.iterations.find((i) => i.id === sprintId);
    if (found === undefined) throw new ResourceNotFoundError(ResourceType.SPRINT, sprintId);
    return found;
  }
  const current = snapshot.iterations.find((i) => {
    const start = dayStart(i.startDate);
    return start <= now.getTime() && now.getTime() < start + i.durationDays * MS_PER_DAY;
  });
  if (current === undefined) {
    throw new ValidationError("No sprint is running now; pass sprintId to judge a specific one.");
  }
  return current;
}

/**
 * The milestone a release question defaults to: the earliest due date still ahead, else the
 * most overdue one, else (none is dated) the one with the most open issues. Closed milestones
 * are never chosen, and an open one whose every item is closed (finished work waiting to be
 * closed) only when no other milestone is open.
 */
export function nearestDueMilestone(
  milestones: readonly SnapshotMilestone[],
  now: Date
): SnapshotMilestone | undefined {
  const allOpen = milestones.filter((m) => m.state === "open");
  const ahead = allOpen.filter((m) => m.openIssues > 0 || m.closedIssues === 0);
  const open = ahead.length > 0 ? ahead : allOpen;
  const dated = open
    .filter((m) => m.dueOn !== undefined && !Number.isNaN(Date.parse(m.dueOn)))
    .sort((a, b) => Date.parse(a.dueOn as string) - Date.parse(b.dueOn as string));
  const upcoming = dated.find((m) => Date.parse(m.dueOn as string) >= now.getTime());
  if (upcoming) return upcoming;
  if (dated.length > 0) return dated[0];
  return [...open].sort((a, b) => b.openIssues - a.openIssues || a.number - b.number)[0];
}

/** Whole hours from `from` to `now`, never negative. */
export function hoursSince(from: string, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - Date.parse(from)) / MS_PER_HOUR));
}

/** Who holds the item: the claiming agent, else its first assignee. */
export function ownerOf(item: SnapshotItem): string | undefined {
  return item.claimedBy ?? item.assignees[0];
}

export function refOfItem(item: SnapshotItem): IssueRef {
  const owner = ownerOf(item);
  return {
    number: item.number,
    title: item.title,
    url: item.url,
    ...(owner !== undefined ? { owner } : {}),
  };
}

export function refOfPr(pr: SnapshotPullRequest): IssueRef {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    ...(pr.author !== undefined ? { owner: pr.author } : {}),
  };
}
