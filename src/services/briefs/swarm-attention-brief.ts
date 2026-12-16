import type { SwarmAttention, SwarmAttentionBrief } from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import type { ListView } from "../../domain/contract/list-result";
import {
  type ProjectSnapshot,
  reviewWaitingSince,
  type SnapshotItem,
} from "../../domain/insights/snapshot";
import { isInReview, issueRef, minutesBetween, readyWork, snapshotCaveats } from "./helpers";
import { envelope, LIST_CAP } from "./shared";
import { buildSwarmAttention } from "./swarm-attention";
import type { BriefDeps } from "./types";

/**
 * Which agents need a decision: budget exhausted/near, blocked, stale (team policy, per-role
 * limit) or idle while ready work waits. One row per agent by the one health rule shared with
 * swarm status and the insights, most urgent first, paged by `page` (omitted: every row), and
 * collapsed into one group per reason with a single bulk call. Healthy agents are only counted.
 */
export async function swarmAttention(
  deps: BriefDeps,
  projectId: string,
  page?: { limit: number; cursor?: string; view?: ListView }
): Promise<SwarmAttentionBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const policy = await deps.stalePolicy();
  const ready = readyWork(snapshot.items);
  const reviewItems = snapshot.items.filter((i) => i.state === "open" && isInReview(i));
  const oldestReview = reviewItems.reduce<number | undefined>((oldest, i) => {
    const age = minutesBetween(reviewWaitingSince(i), now);
    return oldest === undefined || age > oldest ? age : oldest;
  }, undefined);

  const { fleet, healthy, groups, attention } = buildSwarmAttention({
    snapshot,
    policy,
    now,
    readyCount: ready.length,
    ...(page === undefined ? {} : { page }),
  });

  const swarm: SwarmAttention = {
    asOf: now.toISOString(),
    agentsTotal: snapshot.agents.length,
    healthy,
    fleet,
    groups,
    attention,
    reviewQueue: {
      depth: reviewItems.length,
      ...(oldestReview !== undefined ? { oldestMinutes: oldestReview } : {}),
      items: reviewQueueItems(snapshot, reviewItems, now),
    },
    unclaimedReady: ready.length,
  };

  const caveats = snapshotCaveats(snapshot);
  const registryError = snapshot.platform.registryError;
  if (snapshot.meta.truncation.items) {
    caveats.push("Ready-work and review-queue counts come from a capped item list.");
  }
  // The groups carry their own bulk calls; the brief leads with the most urgent one only.
  const nextActions = [
    ...(groups[0]?.next.slice(0, 1) ?? []),
    ...(swarm.reviewQueue.items[0]?.next.slice(0, 1) ?? []),
  ].slice(0, LIST_CAP);
  if (registryError !== undefined) {
    nextActions.unshift({
      tool: "agent_manage",
      args: { action: "list" },
      effect: "read",
      reason: "The registry could not be read for this brief; list agents directly to confirm.",
    });
  }
  return {
    ...envelope(snapshot, now, caveats, nextActions),
    swarm,
    ...(registryError !== undefined ? { registryError } : {}),
  };
}

/**
 * Every task awaiting review, longest wait first, each with the calls a reviewer makes:
 * take it from the queue, judge the work, approve. A reviewer that submitted the work is
 * never named (self-approval is refused); with no reviewer agent the first call registers one.
 */
function reviewQueueItems(
  snapshot: ProjectSnapshot,
  reviewItems: readonly SnapshotItem[],
  now: Date
): SwarmAttention["reviewQueue"]["items"] {
  const reviewers = snapshot.agents
    .filter((a) => a.role === "reviewer")
    .sort((a, b) => Number(b.status === "idle") - Number(a.status === "idle"));
  return reviewItems
    .map((item) => ({ item, waitingMinutes: minutesBetween(reviewWaitingSince(item), now) }))
    .sort((a, b) => b.waitingMinutes - a.waitingMinutes || a.item.number - b.item.number)
    .map(({ item, waitingMinutes }) => {
      const taskId = String(item.number);
      const submittedBy =
        item.claimedBy ?? snapshot.agents.find((a) => a.currentTaskId === taskId)?.id;
      const reviewer = reviewers.find((a) => a.id !== submittedBy);
      const validate: NextAction = {
        tool: "agent_work",
        args: { action: "validate_work_product", taskId },
        effect: "read",
        reason: `Judge the work submitted for ${issueRef(item.number)} before deciding.`,
      };
      const next: NextAction[] =
        reviewer === undefined
          ? [
              {
                tool: "agent_work",
                args: { action: "register", name: "reviewer", role: "reviewer" },
                effect: "write",
                reason: "No reviewer agent other than the submitter exists: register one.",
              },
              validate,
            ]
          : [
              {
                tool: "agent_work",
                args: {
                  action: "checkout_task",
                  agentId: reviewer.id,
                  projectId: snapshot.meta.projectId,
                  reviewQueue: true,
                },
                effect: "write",
                reason: `Have ${reviewer.id} take the next submitted task from the review queue.`,
              },
              validate,
              {
                tool: "agent_work",
                args: { action: "approve_task", reviewerId: reviewer.id, taskId },
                effect: "write",
                reason: `Approve ${issueRef(item.number)} once validation passes (reject_task with feedback otherwise).`,
              },
            ];
      return {
        taskId,
        number: item.number,
        title: item.title,
        url: item.url,
        waitingMinutes,
        ...(submittedBy === undefined ? {} : { submittedBy }),
        next,
      };
    });
}
