import type { NextAction } from "../../../domain/contract/actions";
import type { ProjectSnapshot, SnapshotItem } from "../../../domain/insights/snapshot";
import type { Insight } from "../../../domain/insights/types";
import { isWorkContainer } from "../../agent/ClaimableWork";
import type { Detector, InsightPolicy } from "./policy";
import {
  buildInsight,
  daysSince,
  isAwaitingReview,
  isInProgress,
  isOpen,
  issueSubject,
  itemsCompleteness,
  pointsOrUndefined,
  projectSubject,
  ratio,
  toolCall,
  topBy,
} from "./support";

/** Labels that say how important an issue is (`priority:high`, `P1`, `priority/low`). */
const PRIORITY_LABEL = /^(priority\b|p[0-4]$)/i;

/** An open work item (not an epic or PRD, which hold work rather than being it). */
function isWorkItem(snapshot: ProjectSnapshot, item: SnapshotItem): boolean {
  if (!isOpen(item)) return false;
  const hasOpenChildren = snapshot.items.some((i) => isOpen(i) && i.parentNumber === item.number);
  return !isWorkContainer({
    labels: item.labels,
    issueType: item.issueType,
    openSubIssues: hasOpenChildren ? 1 : 0,
  });
}

/** Unscheduled, unstarted work: open, in no sprint, not claimed, not in progress or review. */
function backlogItems(snapshot: ProjectSnapshot): SnapshotItem[] {
  return snapshot.items.filter(
    (i) =>
      isWorkItem(snapshot, i) &&
      i.sprint === undefined &&
      i.claimedBy === undefined &&
      !isInProgress(i) &&
      !isAwaitingReview(i)
  );
}

interface BacklogGroup {
  type: Insight["type"];
  members: SnapshotItem[];
  /** What the group lacks, for the headline: "have no priority". */
  lacks: string;
  /** Metric name for the count evidence. */
  metric: string;
  /** Oldest-first ranking key of the examples shown. */
  age: (item: SnapshotItem) => number;
  next: NextAction[];
  /** Metric name of the second evidence row: the age of the oldest member, in days. */
  oldestMetric: string;
}

/** One insight per group that reached `backlogGroupMinItems`: a grouped count with the oldest examples. */
function backlogInsight(
  snapshot: ProjectSnapshot,
  policy: InsightPolicy,
  now: Date,
  group: BacklogGroup
): Insight[] {
  const min = policy.thresholds.backlogGroupMinItems;
  if (group.members.length < min) return [];
  const oldest = Math.max(...group.members.map(group.age));
  return [
    buildInsight(
      {
        type: group.type,
        subject: projectSubject(snapshot),
        impact: 0.3 + 0.4 * ratio(group.members.length, min * 4),
        urgency: 0.3 + 0.4 * ratio(group.members.length / min - 1, 3),
        confidence: 0.8 * itemsCompleteness(snapshot),
        headline: `${group.members.length} backlog items ${group.lacks}`,
        evidence: [
          { metric: group.metric, value: group.members.length, threshold: min },
          { metric: group.oldestMetric, value: Math.floor(oldest) },
        ],
        related: topBy(group.members, group.age, 5).map(issueSubject),
        roles: ["pm"],
        next: group.next,
      },
      policy,
      now
    ),
  ];
}

const ageDays = (now: Date) => (item: SnapshotItem) => daysSince(item.createdAt, now);

/** Backlog items nobody ranked: no priority field value and no priority label. */
export const detectBacklogUnprioritized: Detector = (snapshot, policy, now) => {
  const members = backlogItems(snapshot).filter(
    (i) => i.priority === undefined && !i.labels.some((l) => PRIORITY_LABEL.test(l))
  );
  return backlogInsight(snapshot, policy, now, {
    type: "backlog_unprioritized",
    members,
    lacks: "have no priority",
    metric: "unprioritized_items",
    oldestMetric: "oldest_age_days",
    age: ageDays(now),
    next: [
      toolCall(
        "manage_project",
        { action: "list_fields", projectId: snapshot.meta.projectId },
        "read",
        "Find the Priority field and its options"
      ),
      toolCall(
        "manage_project",
        { action: "list_items", projectId: snapshot.meta.projectId },
        "read",
        "List the items with their field values, then set the missing priorities with set_field_value"
      ),
    ],
  });
};

/** Backlog items nobody sized: no points and no estimate. */
export const detectBacklogUnestimated: Detector = (snapshot, policy, now) => {
  const members = backlogItems(snapshot).filter((i) => pointsOrUndefined(i) === undefined);
  return backlogInsight(snapshot, policy, now, {
    type: "backlog_unestimated",
    members,
    lacks: "have no estimate",
    metric: "unestimated_items",
    oldestMetric: "oldest_age_days",
    age: ageDays(now),
    next: [
      toolCall(
        "manage_project",
        { action: "list_fields", projectId: snapshot.meta.projectId },
        "read",
        "Find the Estimate field"
      ),
      toolCall(
        "manage_project",
        { action: "list_items", projectId: snapshot.meta.projectId },
        "read",
        "List the items with their field values, then size them with set_field_value"
      ),
    ],
  });
};

/** Backlog items untouched for `backlogStaleDays`: either still wanted and due a look, or ready to close. */
export const detectBacklogStale: Detector = (snapshot, policy, now) => {
  const days = policy.thresholds.backlogStaleDays;
  const members = backlogItems(snapshot).filter((i) => daysSince(i.updatedAt, now) > days);
  return backlogInsight(snapshot, policy, now, {
    type: "backlog_stale",
    members,
    lacks: `untouched for over ${days} days`,
    metric: "stale_items",
    oldestMetric: "longest_idle_days",
    age: (item) => daysSince(item.updatedAt, now),
    next: [
      toolCall(
        "manage_issues",
        { action: "list", status: "open", sort: "updated", direction: "asc" },
        "read",
        "List the open issues, longest untouched first, to close or re-triage them"
      ),
    ],
  });
};

/** Open work with no parent, milestone or sprint: it belongs to no plan. */
export const detectBacklogOrphaned: Detector = (snapshot, policy, now) => {
  const members = snapshot.items.filter(
    (i) =>
      isWorkItem(snapshot, i) &&
      i.parentNumber === undefined &&
      i.milestoneNumber === undefined &&
      i.sprint === undefined
  );
  return backlogInsight(snapshot, policy, now, {
    type: "backlog_orphaned",
    members,
    lacks: "belong to no parent, milestone or sprint",
    metric: "orphaned_items",
    oldestMetric: "oldest_age_days",
    age: ageDays(now),
    next: [
      toolCall(
        "manage_issues",
        { action: "list", status: "open", milestone: "none" },
        "read",
        "List the open issues without a milestone"
      ),
      toolCall(
        "manage_milestones",
        { action: "list", status: "open" },
        "read",
        "Pick the milestone they belong to, then attach them with manage_issues update"
      ),
    ],
  });
};
