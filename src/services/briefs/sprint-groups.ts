import {
  type BlockedByCause,
  type BlockedEntry,
  groupBlockedByCause,
  type SprintBriefItem,
  type SprintGroups,
} from "../../domain/briefs";
import {
  type ProjectSnapshot,
  reviewWaitingSince,
  type SnapshotItem,
} from "../../domain/insights/snapshot";
import { hasOpenBlocker, isInReview, issueRef } from "./helpers";
import { hoursSince, ownerOf, refOfItem } from "./shared";

/** In-flight work with no sign of life for this long is `idle`. */
export const IDLE_AFTER_HOURS = 24;
/** Items listed per group; the rest are counted in the brief's caveats. */
export const GROUP_CAP = 25;

const IN_PROGRESS = /progress|doing|started/i;
const BLOCKED = /blocked/i;
const DECISION = /decision/i;

export interface SprintItemGroups {
  groups: SprintGroups;
  blockedByCause: BlockedByCause[];
  /** Items left out of a group list by `GROUP_CAP`. */
  omitted: number;
}

function isBlocked(item: SnapshotItem): boolean {
  return hasOpenBlocker(item) || item.agentStatus === "blocked" || BLOCKED.test(item.status ?? "");
}

function blockedReason(item: SnapshotItem): string {
  const open = item.blockedBy.filter((b) => b.state === "open");
  if (open.length > 0) return `blocked by ${open.map((b) => issueRef(b.number)).join(", ")}`;
  if (item.agentStatus === "blocked") return `${item.claimedBy ?? "the agent"} reported it blocked`;
  return `status is "${item.status}"`;
}

function lastActivity(item: SnapshotItem): string {
  return item.heartbeat !== undefined && Date.parse(item.heartbeat) > Date.parse(item.updatedAt)
    ? item.heartbeat
    : item.updatedAt;
}

/** Time in the current state: status entry when stamped, else the last update (a lower bound on a busy item). */
function sinceInState(item: SnapshotItem): string {
  return item.statusEnteredAt ?? item.updatedAt;
}

type GroupName = keyof SprintGroups;

function classify(item: SnapshotItem, now: Date): GroupName {
  if (isBlocked(item)) return "blocked";
  if (isInReview(item)) return "inReview";
  const started = item.claimedBy !== undefined || item.agentStatus === "in_progress";
  const owned = started || item.assignees.length > 0;
  if (!owned && !IN_PROGRESS.test(item.status ?? "")) return "unclaimed";
  return hoursSince(lastActivity(item), now) >= IDLE_AFTER_HOURS ? "idle" : "inProgress";
}

function briefItem(item: SnapshotItem, group: GroupName, now: Date): SprintBriefItem {
  const owner = ownerOf(item);
  let reason: string | undefined;
  let since = sinceInState(item);
  if (group === "blocked") reason = blockedReason(item);
  else if (group === "inReview") since = reviewWaitingSince(item);
  else if (group === "idle") {
    since = lastActivity(item);
    reason = `no activity for ${hoursSince(since, now)}h`;
  }
  return {
    number: item.number,
    title: item.title,
    ...(owner !== undefined ? { owner } : {}),
    ageHours: hoursSince(since, now),
    ...(reason !== undefined ? { reason } : {}),
  };
}

/** Follows open blockers to the issues that block everything else (cycles stop at the repeat). */
function rootBlockers(
  number: number,
  byNumber: ReadonlyMap<number, SnapshotItem>,
  seen: Set<number> = new Set()
): number[] {
  const open = byNumber.get(number)?.blockedBy.filter((b) => b.state === "open") ?? [];
  if (open.length === 0 || seen.has(number)) return [number];
  seen.add(number);
  return [...new Set(open.flatMap((b) => rootBlockers(b.number, byNumber, seen)))];
}

function causeEntries(snapshot: ProjectSnapshot, item: SnapshotItem): BlockedEntry[] {
  const byNumber = new Map(snapshot.items.map((i) => [i.number, i]));
  const blocked = refOfItem(item);
  const entries: BlockedEntry[] = [];
  for (const blocker of item.blockedBy.filter((b) => b.state === "open")) {
    for (const root of rootBlockers(blocker.number, byNumber)) {
      const owner = byNumber.get(root) ? ownerOf(byNumber.get(root) as SnapshotItem) : undefined;
      entries.push({
        cause: "dependency",
        root: issueRef(root),
        ...(owner !== undefined ? { owner } : {}),
        blocked,
      });
    }
  }
  if (item.agentStatus === "blocked" && item.claimedBy !== undefined) {
    entries.push({ cause: "agent_blocked", root: item.claimedBy, owner: item.claimedBy, blocked });
  }
  if (DECISION.test(item.status ?? "") || item.labels.some((l) => DECISION.test(l))) {
    const owner = ownerOf(item);
    entries.push({
      cause: "decision",
      root: issueRef(item.number),
      ...(owner !== undefined ? { owner } : {}),
      blocked,
    });
  }
  const prs = snapshot.pullRequests.filter(
    (p) => p.state === "open" && p.linkedIssueNumbers.includes(item.number)
  );
  for (const pr of prs) {
    const owner = pr.author;
    const withOwner = owner !== undefined ? { owner } : {};
    if (pr.ciState === "failure" || pr.ciState === "error") {
      entries.push({ cause: "ci_red", root: issueRef(pr.number), ...withOwner, blocked });
    } else if (isInReview(item) && pr.reviewDecision !== "approved") {
      entries.push({ cause: "review", root: issueRef(pr.number), ...withOwner, blocked });
    }
  }
  if (isInReview(item) && prs.length === 0) {
    const owner = ownerOf(item);
    entries.push({
      cause: "review",
      root: issueRef(item.number),
      ...(owner !== undefined ? { owner } : {}),
      blocked,
    });
  }
  return entries;
}

/**
 * Every open sprint item in exactly one group (blocked > in review > unclaimed > idle > in
 * progress), longest-waiting first, plus the blocked-or-waiting items folded by root cause.
 */
export function groupSprintItems(
  snapshot: ProjectSnapshot,
  sprintItems: readonly SnapshotItem[],
  now: Date
): SprintItemGroups {
  const groups: SprintGroups = {
    blocked: [],
    unclaimed: [],
    inReview: [],
    idle: [],
    inProgress: [],
  };
  const entries: BlockedEntry[] = [];
  for (const item of sprintItems) {
    if (item.state !== "open") continue;
    const group = classify(item, now);
    groups[group].push(briefItem(item, group, now));
    entries.push(...causeEntries(snapshot, item));
  }
  let omitted = 0;
  for (const name of Object.keys(groups) as GroupName[]) {
    groups[name].sort((a, b) => b.ageHours - a.ageHours || a.number - b.number);
    omitted += Math.max(0, groups[name].length - GROUP_CAP);
    groups[name] = groups[name].slice(0, GROUP_CAP);
  }
  return { groups, blockedByCause: groupBlockedByCause(entries), omitted };
}
