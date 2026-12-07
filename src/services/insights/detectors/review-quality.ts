import type { Insight } from "../../../domain/insights/types";
import type { Detector } from "./policy";
import {
  buildInsight,
  daysSince,
  isAwaitingReview,
  isOpen,
  issueSubject,
  itemsCompleteness,
  MS_PER_HOUR,
  minutesSince,
  prSubject,
  ratio,
  round,
  toolCall,
  topBy,
} from "./support";

const CI_RED = new Set(["failure", "error"]);

/** Items awaiting review whose linked PR has red CI: the submitted work does not validate. */
function failingWorkItemNumbers(snapshot: Parameters<Detector>[0]): Set<number> {
  const out = new Set<number>();
  for (const item of snapshot.items) {
    if (!isAwaitingReview(item)) continue;
    const red = snapshot.pullRequests.some(
      (pr) =>
        pr.state === "open" && CI_RED.has(pr.ciState) && pr.linkedIssueNumbers.includes(item.number)
    );
    if (red) out.add(item.number);
  }
  return out;
}

/** Work submitted for review has waited past the review SLA. */
export const detectReviewQueueAging: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const waiting = snapshot.items
    .filter(isAwaitingReview)
    .map((item) => ({ item, hours: minutesSince(item.updatedAt, now) / 60 }))
    .filter((w) => w.hours > t.reviewQueueHours);
  if (waiting.length === 0) return [];
  const oldest = Math.max(...waiting.map((w) => w.hours));
  const idleReviewers = snapshot.agents.filter(
    (a) => a.role === "reviewer" && a.status === "idle"
  ).length;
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
          toolCall(
            "agent_manage",
            { action: "list", role: "reviewer", status: "idle" },
            "read",
            "Find reviewer agents that can take the queue"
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

/** Open, non-draft PR with failing CI (excluding work already reported as a failing work product). */
export const detectPrCiRed: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const failingWork = failingWorkItemNumbers(snapshot);
  const red = snapshot.pullRequests
    .filter(
      (pr) =>
        pr.state === "open" &&
        !pr.isDraft &&
        CI_RED.has(pr.ciState) &&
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
      (p) =>
        p.state === "open" && CI_RED.has(p.ciState) && p.linkedIssueNumbers.includes(item.number)
    );
    const agentId =
      item.claimedBy ?? snapshot.agents.find((a) => a.currentTaskId === String(item.number))?.id;
    const next = [];
    if (agentId !== undefined) {
      next.push(
        toolCall(
          "agent_work",
          { action: "validate_work_product", agentId, taskId: String(item.number) },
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
        confidence: 0.9,
        headline: `#${item.number} rejected ${item.rejectionCount} times in review`,
        evidence: [
          { metric: "rejections", value: item.rejectionCount, threshold: t.rejectionLoopCount },
        ],
        roles: ["pm", "em", "orchestrator"],
        next: [
          toolCall(
            "agent_work",
            { action: "get_handoff_context", taskId: String(item.number) },
            "read",
            "Read the rejection feedback and history"
          ),
          toolCall(
            "manage_issues",
            { action: "list_comments", issueNumber: item.number },
            "read",
            "Read the review comments; consider splitting the task (agent_manage decompose_task)"
          ),
        ],
      },
      policy,
      now
    )
  );
  return out;
};
