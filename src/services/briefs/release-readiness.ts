import {
  buildReleaseGates,
  buildReleaseReadiness,
  type GateBlocker,
  type ReleaseBlocker,
  type ReleaseReadinessBrief,
} from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import { assessMergeability, hasMergeBlocker } from "../../domain/pull-requests/mergeability";
import { countOf, plural } from "../../domain/text";
import { isComplete, issueRef, priorityRank, snapshotCaveats } from "./helpers";
import { envelope, hoursSince, LIST_CAP, nearestDueMilestone, requireMilestone } from "./shared";
import type { BriefDeps } from "./types";

/**
 * Is the milestone shippable? Blocks on open issues (GitHub's own open count
 * wins over a capped item list), open PRs linked to its issues with red CI or
 * without approval, and approved-but-unmerged PRs. The blockers are also grouped into the
 * scope, ci and review gates (top five each, by priority then age).
 *
 * No `milestone` judges the nearest-due open one and says so in the caveats; with no open
 * milestone there is no release to judge and the verdict is `unknown`.
 */
export async function releaseReadiness(
  deps: BriefDeps,
  projectId: string,
  milestone?: number | string
): Promise<ReleaseReadinessBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const chosen =
    milestone === undefined ? nearestDueMilestone(snapshot.milestones, now) : undefined;
  if (milestone === undefined && chosen === undefined) {
    return {
      ...envelope(
        snapshot,
        now,
        [
          ...snapshotCaveats(snapshot),
          "No open milestone: there is no release to judge. Create a milestone to track one.",
        ],
        [
          {
            tool: "manage_milestones",
            args: { action: "list", status: "all" },
            effect: "read",
            reason: "See which milestones exist.",
          },
        ]
      ),
      readiness: buildReleaseReadiness([], now, undefined, false, buildReleaseGates([], false)),
    };
  }
  const m = chosen ?? requireMilestone(snapshot, milestone as number | string);
  const inMilestone = snapshot.items.filter((i) => i.milestoneNumber === m.number);
  const openItems = inMilestone.filter((i) => i.state === "open");
  const blocking: GateBlocker[] = [];

  for (const item of openItems) {
    blocking.push({
      kind: "open_issue",
      ref: issueRef(item.number),
      ...(item.priority !== undefined ? { priority: item.priority } : {}),
      ageHours: hoursSince(item.createdAt, now),
      reason: `Open in "${m.title}": ${item.title}`,
    });
  }
  if (m.openIssues > openItems.length) {
    const missing = m.openIssues - openItems.length;
    blocking.push({
      kind: "open_issue",
      ref: `milestone:${m.number}`,
      reason: `GitHub reports ${countOf(m.openIssues, "open issue")} in "${m.title}" but ${countOf(missing, "issue")} ${plural(missing, "is", "are")} not on this project board snapshot (not on the board, or the item list was capped).`,
    });
  }

  const byNumber = new Map(inMilestone.map((i) => [i.number, i]));
  for (const pr of snapshot.pullRequests) {
    if (pr.state !== "open" || !pr.linkedIssueNumbers.some((n) => byNumber.has(n))) continue;
    const ref = issueRef(pr.number);
    // A PR is as urgent as the most urgent milestone issue it closes.
    const linked = pr.linkedIssueNumbers.flatMap((n) => byNumber.get(n) ?? []);
    const urgent = linked.sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority))[0];
    const rank = {
      ...(urgent?.priority !== undefined ? { priority: urgent.priority } : {}),
      ageHours: hoursSince(pr.createdAt, now),
    };
    const assessment = assessMergeability({
      state: pr.state,
      draft: pr.isDraft,
      reviewDecision: pr.reviewDecision,
      ciState: pr.ciState,
    });
    const red = hasMergeBlocker(assessment, "ci_failing");
    const approved =
      !hasMergeBlocker(assessment, "changes_requested") &&
      !hasMergeBlocker(assessment, "not_approved");
    if (red) {
      blocking.push({
        kind: "failing_ci",
        ref,
        ...rank,
        reason: `CI is ${pr.ciState} on "${pr.title}".`,
        next: {
          tool: "manage_prs",
          args: { action: "get", pullNumber: pr.number },
          effect: "read",
          reason: "Inspect the PR to find the failing check.",
        },
      });
    }
    if (!approved) {
      blocking.push({
        kind: "unreviewed_pr",
        ref,
        ...rank,
        reason: hasMergeBlocker(assessment, "changes_requested")
          ? `Changes requested on "${pr.title}".`
          : `"${pr.title}" has no approving review${pr.isDraft ? " and is a draft" : ""}.`,
        next: {
          tool: "manage_prs",
          args: { action: "list_reviews", pullNumber: pr.number },
          effect: "read",
          reason: "See which reviews exist and who must still review.",
        },
      });
    }
    if (approved && !red) {
      blocking.push({
        kind: "open_pr",
        ref,
        ...rank,
        reason: `"${pr.title}" is approved${pr.ciState === "pending" ? ", CI pending" : ""} but not merged.`,
        next: {
          tool: "manage_prs",
          args: { action: "get", pullNumber: pr.number },
          effect: "read",
          reason: "Confirm CI is green, then merge.",
        },
      });
    }
  }

  const complete = isComplete(snapshot) && snapshot.platform.registryError === undefined;
  const plain: ReleaseBlocker[] = blocking.map(({ priority: _p, ageHours: _a, ...rest }) => rest);
  const readiness = buildReleaseReadiness(
    plain,
    now,
    m.title,
    complete,
    buildReleaseGates(blocking, complete)
  );
  const caveats = snapshotCaveats(snapshot);
  if (chosen !== undefined) {
    caveats.unshift(
      `No milestone was named: judged the ${chosen.dueOn === undefined ? "open milestone with the most open issues" : "nearest-due open milestone"} "${chosen.title}" (#${chosen.number}). Pass a milestone to judge another.`
    );
  }
  if (readiness.verdict === "unknown") {
    caveats.push(
      "Nothing blocking was found, but the read was incomplete (a capped list or an unreadable source): readiness is unknown, not confirmed. Resolve the caveats above, or check the open issues and PRs directly."
    );
  } else if (readiness.verdict === "blocked" && !complete) {
    caveats.push("The blocker list is a lower bound: the read was incomplete.");
  }
  const blockerCalls = plain.flatMap((b) => (b.next ? [b.next] : [])).slice(0, LIST_CAP);
  const nextActions: NextAction[] =
    plain.length > 0
      ? blockerCalls.length > 0
        ? blockerCalls
        : [
            {
              tool: "analytics",
              args: { action: "critical_path", projectId: snapshot.meta.projectId },
              effect: "read",
              reason: `Open issues keep "${m.title}" from release: trace the chain that holds them.`,
            },
          ]
      : [
          {
            tool: "manage_releases",
            args: { action: "get_latest" },
            effect: "read",
            reason: `Nothing blocks "${m.title}"; check the latest release before cutting the next one.`,
          },
        ];
  return { ...envelope(snapshot, now, caveats, nextActions), readiness };
}
