import type { NextAction } from "../../../domain/contract/actions";
import type { SnapshotItem, SnapshotPullRequest } from "../../../domain/insights/snapshot";
import type { Detector } from "./policy";
import {
  buildInsight,
  claimHolder,
  issueSubject,
  minutesSince,
  prSubject,
  ratio,
  reviewerAgentId,
  round,
  toolCall,
  topBy,
} from "./support";

/** Agent statuses that mean the claim is settled: nothing left to do for the task. */
const SETTLED_STATUSES = new Set(["completed", "unclaimed"]);

function awaitingApproval(item: SnapshotItem): boolean {
  return item.agentStatus === "review" || item.reviewState === "awaiting_review";
}

/**
 * The work finished on GitHub, the task did not. Two shapes, both fed by the webhook-driven
 * snapshot refresh:
 * - a MERGED pull request links an issue whose claim is still held (merged without a closing
 *   keyword, or the agent never submitted);
 * - the issue is already CLOSED (a closing keyword fired on merge) but its claim and
 *   agent_status were never settled, so the registry still counts the agent as busy.
 *
 * The holder is the board's claim while the work runs. Submitting it for review clears that
 * claim (agent_status `review`), so from then on only the registry agent whose current task it
 * is still holds it ({@link claimHolder}).
 *
 * Settling needs a reviewer's verdict when the work is in review (approve_task clears the
 * claim and closes the issue), or the holder's submit_for_review when it never reached the
 * queue; the insight names that exact call. Nothing acts on its own.
 */
export const detectPrMergedUnsettled: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const merged = snapshot.pullRequests.filter((pr) => pr.state === "merged");

  const unsettled: Array<{ item: SnapshotItem; holder: string; pr?: SnapshotPullRequest }> = [];
  for (const item of snapshot.items) {
    if (SETTLED_STATUSES.has(item.agentStatus ?? "")) continue;
    const pr = merged.find((p) => p.linkedIssueNumbers.includes(item.number));
    if (!pr && item.state !== "closed") continue;
    const holder = claimHolder(snapshot, item.number);
    if (holder !== undefined) unsettled.push({ item, holder, pr });
  }

  const reviewer = reviewerAgentId(snapshot);
  const withAge = unsettled.map((u) => ({
    ...u,
    hours: minutesSince(u.pr?.updatedAt ?? u.item.closedAt ?? u.item.updatedAt, now) / 60,
  }));

  return topBy(withAge, (u) => u.hours, t.maxInsightsPerType).map(({ item, holder, pr, hours }) => {
    const taskId = String(item.number);
    const status = item.agentStatus ?? "claimed";
    const next: NextAction[] = [];
    if (awaitingApproval(item)) {
      next.push(
        reviewer === undefined
          ? toolCall(
              "agent_work",
              { action: "register", name: "reviewer", role: "reviewer" },
              "write",
              "No reviewer agent is registered: register one, then approve the merged work with it"
            )
          : toolCall(
              "agent_work",
              {
                action: "approve_task",
                reviewerId: reviewer,
                taskId,
                summary: pr ? `PR #${pr.number} merged` : "Work merged on GitHub",
              },
              "write",
              `Approve #${taskId}: its work is already on GitHub; this closes the issue and frees ${holder}`
            )
      );
    } else {
      next.push(
        toolCall(
          "agent_work",
          {
            action: "submit_for_review",
            agentId: holder,
            taskId,
            summary: pr ? `PR #${pr.number} merged` : "Work merged on GitHub",
          },
          "write",
          `${holder} still holds #${taskId} although the work merged: submit it so a reviewer can settle it`
        ),
        toolCall(
          "agent_work",
          {
            action: "complete_task",
            agentId: holder,
            taskId,
            summary: pr ? `PR #${pr.number} merged` : "Work merged on GitHub",
            ...(pr ? { prNumber: pr.number } : {}),
          },
          "write",
          "Complete it directly instead, when the review gate is switched off in the ops policy"
        )
      );
    }
    if (pr) {
      next.push(
        toolCall(
          "manage_prs",
          { action: "get", pullNumber: pr.number },
          "read",
          "Open the merged PR"
        )
      );
    }

    return buildInsight(
      {
        type: "pr_merged_unsettled",
        subject: issueSubject(item),
        impact: 0.6,
        urgency: 0.5 + 0.5 * ratio(hours, 24),
        confidence: pr ? 0.9 : 0.7,
        headline: pr
          ? `#${item.number} is still ${status} although PR #${pr.number} merged`
          : `#${item.number} is closed but ${holder}'s claim is still ${status}`,
        evidence: [
          { metric: "agent_status", value: status, threshold: "completed" },
          pr
            ? { metric: "merged_pr", value: pr.number }
            : { metric: "issue_state", value: item.state },
          { metric: "hours_since_merge", value: round(Math.max(0, hours), 1) },
        ],
        related: pr ? [prSubject(pr)] : [],
        roles: ["reviewer", "orchestrator", "worker"],
        agentIds: [holder],
        next,
      },
      policy,
      now
    );
  });
};
