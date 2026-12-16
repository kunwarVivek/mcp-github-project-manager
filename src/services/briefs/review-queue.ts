import type { ReviewQueueBrief, ReviewQueueItem } from "../../domain/briefs";
import { reviewWaitingSince, type SnapshotPullRequest } from "../../domain/insights/snapshot";
import { assessMergeability } from "../../domain/pull-requests/mergeability";
import { countOf } from "../../domain/text";
import { isInReview, snapshotCaveats } from "./helpers";
import { envelope, ownerOf, refOfItem } from "./shared";
import type { BriefDeps } from "./types";

export const DEFAULT_REVIEW_QUEUE_LIMIT = 30;
export const MAX_REVIEW_QUEUE_LIMIT = 100;

/** The open PR that carries the task: a ready one over a draft, then the most recently updated. */
function prOf(
  prs: readonly SnapshotPullRequest[],
  taskNumber: number
): SnapshotPullRequest | undefined {
  return prs
    .filter((p) => p.state === "open" && p.linkedIssueNumbers.includes(taskNumber))
    .sort(
      (a, b) =>
        Number(a.isDraft) - Number(b.isDraft) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    )[0];
}

/**
 * Work waiting for a verdict, the longest wait first (so the SLA breaches lead), each with its
 * rework count and, where a PR links the task, what stands between that PR and a merge (the
 * shared merge predicate). The list is bounded by `limit`; `total` and `overSla` count them all.
 */
export async function reviewQueueBrief(
  deps: BriefDeps,
  projectId: string,
  opts: { limit?: number } = {}
): Promise<ReviewQueueBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const limit = Math.min(opts.limit ?? DEFAULT_REVIEW_QUEUE_LIMIT, MAX_REVIEW_QUEUE_LIMIT);
  const slaHours = await deps.reviewSlaHours();
  const slaMinutes = slaHours * 60;
  const caveats = snapshotCaveats(snapshot);

  const waiting = snapshot.items.filter((i) => i.state === "open" && isInReview(i));
  let unstamped = 0;
  const all = waiting.map((item): ReviewQueueItem => {
    if (item.reviewRequestedAt === undefined) unstamped++;
    const submittedAt = reviewWaitingSince(item);
    const waitMinutes = Math.max(0, Math.floor((now.getTime() - Date.parse(submittedAt)) / 60_000));
    const owner = ownerOf(item);
    const pr = prOf(snapshot.pullRequests, item.number);
    const assessment =
      pr === undefined
        ? undefined
        : assessMergeability({
            state: pr.state,
            draft: pr.isDraft,
            reviewDecision: pr.reviewDecision,
            ciState: pr.ciState,
          });
    return {
      task: refOfItem(item),
      ...(owner === undefined ? {} : { submitter: owner }),
      submittedAt,
      waitMinutes,
      slaMinutes,
      overSla: waitMinutes > slaMinutes,
      reworkCount: item.rejectionCount,
      approximate: item.rejectionsPartial === true,
      ...(pr === undefined || assessment === undefined
        ? {}
        : {
            pr: {
              number: pr.number,
              url: pr.url,
              mergeable: assessment.mergeable,
              blockers: assessment.blockers,
            },
          }),
    };
  });
  all.sort((a, b) => b.waitMinutes - a.waitMinutes || a.task.number - b.task.number);

  if (unstamped > 0) {
    caveats.push(
      `${countOf(unstamped, "task")} ${unstamped === 1 ? "has" : "have"} no recorded hand-over time; the wait is measured from the last update.`
    );
  }
  if (all.some((i) => i.approximate)) {
    caveats.push(
      "Some rework counts are lower bounds: the rework scan did not cover every thread."
    );
  }
  if (all.length > limit) {
    caveats.push(`Showing the ${limit} longest waits of ${all.length}.`);
  }
  return {
    ...envelope(snapshot, now, caveats, []),
    slaHours,
    slaMinutes,
    total: all.length,
    overSla: all.filter((i) => i.overSla).length,
    items: all.slice(0, limit),
  };
}
