import { staleLimitFor } from "../../../domain/agent-health";
import { snapshotLastSeen } from "../../../domain/insights/fleet-health";
import { reviewWaitingSince, type SnapshotPullRequest } from "../../../domain/insights/snapshot";
import type { Insight } from "../../../domain/insights/types";
import { assessMergeability, hasMergeBlocker } from "../../../domain/pull-requests/mergeability";
import type { Detector } from "./policy";
import {
  buildInsight,
  claimHolder,
  daysSince,
  isAwaitingReview,
  isOpen,
  issueSubject,
  itemsCompleteness,
  MS_PER_HOUR,
  minutesSince,
  prSubject,
  ratio,
  reviewerAgentId,
  round,
  taskIssueNumber,
  toolCall,
  topBy,
} from "./support";

/** Does this PR's CI rollup block a merge? The same predicate as the merge preview and the release brief. */
const ciRed = (pr: SnapshotPullRequest): boolean =>
  hasMergeBlocker(
    assessMergeability({ state: pr.state, draft: pr.isDraft, ciState: pr.ciState }),
    "ci_failing"
  );

/** The agents holding the issues a PR links: the workers this PR is about. */
function prAgents(
  snapshot: Parameters<Detector>[0],
  pr: { linkedIssueNumbers: readonly number[] }
): { agentIds?: string[] } {
  const holders = new Set<string>();
  for (const n of pr.linkedIssueNumbers) {
    const holder = claimHolder(snapshot, n);
    if (holder !== undefined) holders.add(holder);
  }
  return holders.size === 0 ? {} : { agentIds: [...holders] };
}

/** Items awaiting review whose linked PR has red CI: the submitted work does not validate. */
function failingWorkItemNumbers(snapshot: Parameters<Detector>[0]): Set<number> {
  const out = new Set<number>();
  for (const item of snapshot.items) {
    if (!isAwaitingReview(item)) continue;
    const red = snapshot.pullRequests.some(
      (pr) => pr.state === "open" && ciRed(pr) && pr.linkedIssueNumbers.includes(item.number)
    );
    if (red) out.add(item.number);
  }
  return out;
}

/**
 * Work is waiting for a reviewer, however fresh: the reviewer's own entry point. The calls are
 * the reviewer's (take the queue, judge the work, approve), unlike `review_queue_aging`, which
 * speaks to whoever must staff the queue once the SLA is missed.
 */
export const detectReviewPending: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const waiting = snapshot.items
    .filter(isAwaitingReview)
    .map((item) => ({ item, hours: minutesSince(reviewWaitingSince(item), now) / 60 }))
    .sort((a, b) => b.hours - a.hours);
  const [oldest] = waiting;
  if (!oldest) return [];
  const reviewer = reviewerAgentId(snapshot);
  const taskId = String(oldest.item.number);
  const next = [
    reviewer === undefined
      ? toolCall(
          "agent_work",
          { action: "register", name: "reviewer", role: "reviewer" },
          "write",
          "No reviewer agent is registered: register one, then check out the review queue with it"
        )
      : toolCall(
          "agent_work",
          {
            action: "checkout_task",
            agentId: reviewer,
            projectId: snapshot.meta.projectId,
            reviewQueue: true,
          },
          "write",
          "Take the oldest submitted task from the review queue"
        ),
    toolCall(
      "agent_work",
      { action: "validate_work_product", taskId },
      "read",
      `Judge the work submitted for #${taskId} before deciding`
    ),
  ];
  if (reviewer !== undefined) {
    next.push(
      toolCall(
        "agent_work",
        { action: "approve_task", reviewerId: reviewer, taskId },
        "write",
        `Approve #${taskId} once validation passes (reject_task with feedback otherwise)`
      )
    );
  }
  return [
    buildInsight(
      {
        type: "review_pending",
        subject: { kind: "project", ref: snapshot.meta.projectId, title: snapshot.meta.title },
        impact: 0.4 + 0.6 * ratio(waiting.length, 5),
        urgency: 0.4 + 0.6 * ratio(oldest.hours, t.reviewQueueHours),
        confidence: 0.9 * itemsCompleteness(snapshot),
        headline: `${waiting.length} task${waiting.length === 1 ? "" : "s"} awaiting review, oldest ${Math.floor(oldest.hours)}h`,
        evidence: [
          { metric: "awaiting_review", value: waiting.length },
          {
            metric: "oldest_wait_hours",
            value: round(oldest.hours, 1),
            threshold: t.reviewQueueHours,
          },
        ],
        related: waiting.slice(0, 5).map((w) => issueSubject(w.item)),
        roles: ["reviewer"],
        next,
      },
      policy,
      now
    ),
  ];
};

/** Work submitted for review has waited past the review SLA. */
export const detectReviewQueueAging: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const waiting = snapshot.items
    .filter(isAwaitingReview)
    .map((item) => ({ item, hours: minutesSince(reviewWaitingSince(item), now) / 60 }))
    .filter((w) => w.hours > t.reviewQueueHours);
  if (waiting.length === 0) return [];
  const oldest = Math.max(...waiting.map((w) => w.hours));
  const idleReviewers = snapshot.agents.filter(
    (a) => a.role === "reviewer" && a.status === "idle"
  ).length;
  const reviewer = reviewerAgentId(snapshot);
  return [
    buildInsight(
      {
        type: "review_queue_aging",
        subject: { kind: "project", ref: snapshot.meta.projectId, title: snapshot.meta.title },
        impact: 0.4 + 0.6 * ratio(waiting.length, 5),
        urgency: 0.4 + 0.6 * ratio(oldest - t.reviewQueueHours, t.reviewQueueHours * 2),
        confidence: 0.8 * itemsCompleteness(snapshot),
        headline: `${waiting.length} item${waiting.length === 1 ? "" : "s"} waiting on review over ${t.reviewQueueHours}h, oldest ${Math.floor(oldest)}h`,
        evidence: [
          { metric: "items_over_sla", value: waiting.length },
          { metric: "oldest_wait_hours", value: round(oldest, 1), threshold: t.reviewQueueHours },
          { metric: "idle_reviewer_agents", value: idleReviewers },
        ],
        related: topBy(waiting, (w) => w.hours, 5).map((w) => issueSubject(w.item)),
        roles: ["reviewer", "em", "orchestrator"],
        next: [
          reviewer === undefined
            ? toolCall(
                "agent_work",
                { action: "register", name: "reviewer", role: "reviewer" },
                "write",
                "No reviewer agent is registered: register one to staff the queue"
              )
            : toolCall(
                "agent_work",
                {
                  action: "checkout_task",
                  agentId: reviewer,
                  projectId: snapshot.meta.projectId,
                  reviewQueue: true,
                },
                "write",
                `Have ${reviewer} take the oldest submitted task from the review queue`
              ),
          toolCall(
            "manage_prs",
            { action: "list", state: "open" },
            "read",
            "List the open pull requests behind the queue"
          ),
        ],
      },
      policy,
      now
    ),
  ];
};

/**
 * The submitter of a task in review has been silent past its role's stale limit while the review
 * waits. A silent submitter is never reclaimed (the review stays queued), so the signal tells the
 * EM that nobody is behind the work: a reviewer's verdict does not need the submitter, and a
 * rejection hands the rework back to the pool once the hold's owner is silent past the limit.
 */
export const detectReviewSubmitterSilent: Detector = (snapshot, policy, now) => {
  if (snapshot.platform.registryError) return [];
  const itemsByNumber = new Map(snapshot.items.map((i) => [i.number, i]));
  const silent = snapshot.agents
    .filter((a) => a.status === "needs_review" && a.external !== true)
    .flatMap((agent) => {
      const number = taskIssueNumber(agent.currentTaskId);
      const item = number === undefined ? undefined : itemsByNumber.get(number);
      const seen = snapshotLastSeen(agent, snapshot);
      if (item === undefined || !isAwaitingReview(item) || seen === undefined) return [];
      const limit = staleLimitFor(policy.stale, agent.role);
      const silentMinutes = minutesSince(seen, now);
      return silentMinutes > limit ? [{ agent, item, silentMinutes, limit }] : [];
    });
  return topBy(silent, (s) => s.silentMinutes, policy.thresholds.maxInsightsPerType).map(
    ({ agent, item, silentMinutes, limit }) => {
      const waitingMinutes = minutesSince(reviewWaitingSince(item), now);
      const reviewer = reviewerAgentId(snapshot);
      const taskId = String(item.number);
      return buildInsight(
        {
          type: "review_submitter_silent",
          subject: issueSubject(item),
          impact: 0.5,
          urgency: 0.5 + 0.5 * ratio(silentMinutes - limit, limit * 3),
          confidence: 0.85 * itemsCompleteness(snapshot),
          headline: `${agent.name} submitted #${item.number} for review and has been silent for ${Math.floor(silentMinutes)}m (limit ${limit}m)`,
          evidence: [
            {
              metric: "submitter_silent_minutes",
              value: Math.floor(silentMinutes),
              threshold: limit,
            },
            { metric: "review_waiting_minutes", value: Math.floor(waitingMinutes) },
          ],
          related: [{ kind: "agent" as const, ref: agent.id, title: agent.name }],
          agentIds: [agent.id],
          roles: ["em", "orchestrator"],
          next: [
            reviewer === undefined
              ? toolCall(
                  "agent_work",
                  { action: "register", name: "reviewer", role: "reviewer" },
                  "write",
                  "No reviewer agent is registered: register one; a verdict does not need the submitter"
                )
              : toolCall(
                  "agent_work",
                  {
                    action: "checkout_task",
                    agentId: reviewer,
                    projectId: snapshot.meta.projectId,
                    reviewQueue: true,
                  },
                  "write",
                  `Have ${reviewer} review #${taskId} now: approve or reject works without the submitter`
                ),
            toolCall(
              "agent_work",
              { action: "get_my_state", agentId: agent.id },
              "read",
              `Read ${agent.name}'s state: its beat and review wait`
            ),
          ],
        },
        policy,
        now
      );
    }
  );
};

/** Open, non-draft PR with failing CI (excluding work already reported as a failing work product). */
export const detectPrCiRed: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const failingWork = failingWorkItemNumbers(snapshot);
  const red = snapshot.pullRequests
    .filter(
      (pr) =>
        pr.state === "open" &&
        !pr.isDraft &&
        ciRed(pr) &&
        !pr.linkedIssueNumbers.some((n) => failingWork.has(n))
    )
    .map((pr) => ({ pr, ageHours: (now.getTime() - Date.parse(pr.updatedAt)) / MS_PER_HOUR }));

  return topBy(red, (r) => r.ageHours, t.maxInsightsPerType).map(({ pr, ageHours }) =>
    buildInsight(
      {
        type: "pr_ci_red",
        subject: prSubject(pr),
        impact: 0.6,
        urgency: 0.5 + 0.5 * ratio(ageHours, 48),
        confidence: 0.9,
        headline: `PR #${pr.number} has failing CI (${pr.ciState})`,
        evidence: [
          { metric: "ci_state", value: pr.ciState, threshold: "success" },
          { metric: "hours_since_update", value: round(Math.max(0, ageHours), 1) },
        ],
        roles: ["worker", "reviewer", "em"],
        ...prAgents(snapshot, pr),
        next: [
          toolCall(
            "manage_prs",
            { action: "get", pullNumber: pr.number },
            "read",
            "Open the PR and its checks"
          ),
        ],
      },
      policy,
      now
    )
  );
};

/** Open PR untouched past the stale window. */
export const detectPrStale: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const stale = snapshot.pullRequests
    .filter((pr) => pr.state === "open" && !pr.isDraft)
    .map((pr) => ({ pr, ageDays: daysSince(pr.updatedAt, now) }))
    .filter((s) => s.ageDays > t.prStaleDays);

  return topBy(stale, (s) => s.ageDays, t.maxInsightsPerType).map(({ pr, ageDays }) =>
    buildInsight(
      {
        type: "pr_stale",
        subject: prSubject(pr),
        impact: 0.4 + 0.6 * ratio(ageDays / t.prStaleDays - 1, 3),
        urgency: 0.5,
        confidence: 0.8,
        headline: `PR #${pr.number} idle for ${Math.floor(ageDays)}d (review: ${pr.reviewDecision})`,
        evidence: [
          { metric: "idle_days", value: round(ageDays, 1), threshold: t.prStaleDays },
          { metric: "review_decision", value: pr.reviewDecision },
        ],
        roles: ["reviewer", "worker", "em"],
        ...prAgents(snapshot, pr),
        next: [
          toolCall(
            "manage_prs",
            { action: "get", pullNumber: pr.number },
            "read",
            "Open the PR to decide: review, update or close"
          ),
        ],
      },
      policy,
      now
    )
  );
};

/** Work submitted for review while its PR's checks are red: it will bounce. */
export const detectWorkProductFailing: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const failing = failingWorkItemNumbers(snapshot);
  const items = snapshot.items.filter((i) => failing.has(i.number));
  return topBy(items, (i) => daysSince(i.updatedAt, now), t.maxInsightsPerType).map((item) => {
    const pr = snapshot.pullRequests.find(
      (p) => p.state === "open" && ciRed(p) && p.linkedIssueNumbers.includes(item.number)
    );
    const agentId =
      item.claimedBy ?? snapshot.agents.find((a) => a.currentTaskId === String(item.number))?.id;
    const next = [];
    if (agentId !== undefined) {
      next.push(
        toolCall(
          "agent_work",
          { action: "validate_work_product", taskId: String(item.number) },
          "read",
          "Validate the submitted work product against the task"
        )
      );
    }
    if (pr) {
      next.push(
        toolCall(
          "manage_prs",
          { action: "get", pullNumber: pr.number },
          "read",
          "Open the PR and its failing checks"
        )
      );
    }
    return buildInsight(
      {
        type: "work_product_failing",
        subject: issueSubject(item),
        impact: 0.8,
        urgency: 0.7,
        confidence: 0.85,
        headline: `#${item.number} awaits review but PR #${pr?.number} CI is ${pr?.ciState}`,
        evidence: [
          { metric: "pr_ci_state", value: pr?.ciState ?? "unknown", threshold: "success" },
          { metric: "review_status", value: item.status ?? "review" },
        ],
        related: pr ? [prSubject(pr)] : [],
        roles: ["reviewer", "orchestrator", "worker"],
        ...(agentId === undefined ? {} : { agentIds: [agentId] }),
        next,
      },
      policy,
      now
    );
  });
};

/** Work bounced back by reviewers again and again. */
export const detectRejectionLoop: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const looping = snapshot.items.filter(
    (i) => isOpen(i) && i.rejectionCount >= t.rejectionLoopCount
  );
  const out: Insight[] = topBy(looping, (i) => i.rejectionCount, t.maxInsightsPerType).map((item) =>
    buildInsight(
      {
        type: "rejection_loop",
        subject: issueSubject(item),
        impact: 0.5 + 0.5 * ratio(item.rejectionCount - t.rejectionLoopCount, 3),
        urgency: 0.6,
        confidence: item.rejectionsPartial === true ? 0.7 : 0.9,
        headline: `#${item.number} rejected ${item.rejectionsPartial === true ? "at least " : ""}${item.rejectionCount} times in review`,
        evidence: [
          { metric: "rejections", value: item.rejectionCount, threshold: t.rejectionLoopCount },
        ],
        roles: ["pm", "em", "orchestrator"],
        next: [
          toolCall(
            "manage_issues",
            { action: "list_comments", issueNumber: item.number },
            "read",
            "Read the rejection feedback and review comments to see what keeps failing"
          ),
          toolCall(
            "agent_manage",
            {
              action: "decompose_task",
              projectId: snapshot.meta.projectId,
              taskId: String(item.number),
              subtasks: [
                {
                  title: `Core of #${item.number}: ${item.title}`,
                  description: `The part of #${item.number} that already passes review.`,
                },
                {
                  title: `Remainder of #${item.number}: ${item.title}`,
                  description: `What reviewers keep rejecting in #${item.number}; address the review feedback.`,
                },
              ],
              dryRun: true,
            },
            "write",
            "Preview splitting the task into smaller pieces (edit the subtasks, then rerun without dryRun)"
          ),
        ],
      },
      policy,
      now
    )
  );
  return out;
};
