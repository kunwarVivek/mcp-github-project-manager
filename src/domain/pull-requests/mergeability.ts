/**
 * The one merge predicate. Insights, the release-readiness brief and the `manage_prs` merge
 * preview all ask "what stands between this pull request and a merge?" and must agree.
 * Each caller carries a different slice of PR data (a project snapshot has the review decision
 * and CI rollup; GitHub's `pulls.get` has the conflict state), so every input field except
 * `state` and `draft` is optional: an absent field is not judged, never assumed good or bad.
 */

export type MergeBlockerCode =
  | "merged"
  | "closed"
  | "draft"
  | "changes_requested"
  | "not_approved"
  | "ci_failing"
  | "ci_pending"
  | "conflicts"
  | "mergeability_unknown"
  | "blocked";

export interface MergeBlocker {
  code: MergeBlockerCode;
  reason: string;
}

export interface MergeabilityInput {
  state: "open" | "closed" | "merged";
  draft: boolean;
  /** Snapshot review rollup. `review_required` and `none` both mean no approval yet. */
  reviewDecision?: "approved" | "changes_requested" | "review_required" | "none";
  /** Snapshot rollup of the head commit's checks. */
  ciState?: "success" | "failure" | "error" | "pending" | "expected" | "none";
  /** GitHub's own verdict; `null` while it is still computing. */
  mergeable?: boolean | null;
  /** GitHub's `mergeable_state` (`dirty`, `blocked`, `behind`, `clean`, ...). */
  mergeableState?: string;
}

export interface MergeAssessment {
  mergeable: boolean;
  blockers: MergeBlocker[];
}

/** Blockers of one pull request; `mergeable` is true exactly when there are none. */
export function assessMergeability(pr: MergeabilityInput): MergeAssessment {
  const blockers: MergeBlocker[] = [];
  if (pr.state === "merged") blockers.push({ code: "merged", reason: "Already merged." });
  else if (pr.state === "closed") {
    blockers.push({ code: "closed", reason: "Pull request is closed." });
  }
  if (pr.draft) blockers.push({ code: "draft", reason: "Pull request is a draft." });
  if (pr.reviewDecision === "changes_requested") {
    blockers.push({ code: "changes_requested", reason: "Changes were requested." });
  } else if (pr.reviewDecision !== undefined && pr.reviewDecision !== "approved") {
    blockers.push({ code: "not_approved", reason: "No approving review." });
  }
  if (pr.ciState === "failure" || pr.ciState === "error") {
    blockers.push({ code: "ci_failing", reason: `CI is ${pr.ciState}.` });
  } else if (pr.ciState === "pending" || pr.ciState === "expected") {
    blockers.push({ code: "ci_pending", reason: "CI has not finished." });
  }
  if (pr.mergeable === false) {
    blockers.push({
      code: "conflicts",
      reason: `Not mergeable (${pr.mergeableState ?? "conflicts"}).`,
    });
  } else if (pr.mergeable === null) {
    blockers.push({
      code: "mergeability_unknown",
      reason: "GitHub is still computing mergeability.",
    });
  } else if (pr.mergeable === true && pr.mergeableState === "blocked") {
    blockers.push({ code: "blocked", reason: "Blocked by required reviews or status checks." });
  }
  return { mergeable: blockers.length === 0, blockers };
}

/** Does `assessment` carry a blocker of this kind? */
export function hasMergeBlocker(assessment: MergeAssessment, code: MergeBlockerCode): boolean {
  return assessment.blockers.some((b) => b.code === code);
}
