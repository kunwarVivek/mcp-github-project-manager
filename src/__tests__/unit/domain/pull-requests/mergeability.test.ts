import { describe, expect, it, vi } from "vitest";
import { assessMergeability, hasMergeBlocker } from "../../../../domain/pull-requests/mergeability";
import type { GitHubPullRequestRepository } from "../../../../infrastructure/github/repositories/GitHubPullRequestRepository";
import { BriefService } from "../../../../services/briefs/BriefService";
import { DEFAULT_INSIGHT_POLICY, DETECTORS } from "../../../../services/insights/detectors";
import { PullRequestService } from "../../../../services/PullRequestService";
import { asFactory } from "../../../helpers/mockTypes";
import { item, NOW, pr, snapshot } from "../../services/insights/snapshotFixture";

/** One PR per way a merge goes wrong, plus a clean one. */
const DRAFT = pr({ number: 1, isDraft: true, reviewDecision: "review_required", ciState: "none" });
const CHANGES = pr({ number: 2, reviewDecision: "changes_requested", ciState: "success" });
const RED = pr({ number: 3, reviewDecision: "approved", ciState: "failure" });
const CLEAN = pr({ number: 4, reviewDecision: "approved", ciState: "success" });
const PRS = [DRAFT, CHANGES, RED, CLEAN].map((p) => ({
  ...p,
  linkedIssueNumbers: [p.number + 100],
}));

const fixture = () =>
  snapshot({
    items: PRS.map((p) => item({ number: p.number + 100, milestoneNumber: 1 })),
    milestones: [{ number: 1, title: "v1", state: "open", openIssues: 4, closedIssues: 0 }],
    pullRequests: PRS,
  });

const assess = (p: (typeof PRS)[number]) =>
  assessMergeability({
    state: p.state,
    draft: p.isDraft,
    reviewDecision: p.reviewDecision,
    ciState: p.ciState,
  });

describe("assessMergeability", () => {
  it("names every blocker and is mergeable only when there is none", () => {
    expect(assess(PRS[0]).blockers.map((b) => b.code)).toEqual(["draft", "not_approved"]);
    expect(assess(PRS[1]).blockers.map((b) => b.code)).toEqual(["changes_requested"]);
    expect(assess(PRS[2]).blockers.map((b) => b.code)).toEqual(["ci_failing"]);
    expect(assess(PRS[3])).toEqual({ mergeable: true, blockers: [] });
  });

  it("judges only the fields it was given", () => {
    expect(assessMergeability({ state: "open", draft: false }).mergeable).toBe(true);
    const unknown = assessMergeability({ state: "open", draft: false, mergeable: null });
    expect(hasMergeBlocker(unknown, "mergeability_unknown")).toBe(true);
    const conflict = assessMergeability({
      state: "open",
      draft: false,
      mergeable: false,
      mergeableState: "dirty",
    });
    expect(conflict.blockers).toEqual([{ code: "conflicts", reason: "Not mergeable (dirty)." }]);
  });
});

describe("one merge predicate across consumers", () => {
  it("insights, release readiness and the merge preview agree on the same PRs", async () => {
    const snap = fixture();

    // Insights: red CI is reported for exactly the PRs the predicate calls ci_failing.
    const redInsights = DETECTORS.pr_ci_red(snap, DEFAULT_INSIGHT_POLICY, NOW);
    const predicateRed = PRS.filter(
      (p) => !p.isDraft && hasMergeBlocker(assess(p), "ci_failing")
    ).map((p) => p.number);
    expect(predicateRed).toEqual([3]);
    expect(redInsights.map((i) => i.subject.ref)).toEqual(predicateRed.map((n) => `#${n}`));

    // Release readiness: each PR lands in the gate the predicate dictates.
    const brief = await new BriefService({
      snapshots: { take: async () => snap },
      now: () => NOW,
    }).releaseReadiness("PVT_1", 1);
    const kinds = (n: number) =>
      brief.readiness.blocking.filter((b) => b.ref === `#${n}`).map((b) => b.kind);
    expect(kinds(1)).toEqual(["unreviewed_pr"]);
    expect(kinds(2)).toEqual(["unreviewed_pr"]);
    expect(kinds(3)).toEqual(["failing_ci"]);
    expect(kinds(4)).toEqual(["open_pr"]);
    const changes = brief.readiness.blocking.find(
      (b) => b.ref === "#2" && b.kind === "unreviewed_pr"
    );
    expect(changes?.reason).toContain("Changes requested");

    // Merge preview: the same predicate decides wouldMerge from GitHub's own data.
    const getMergeability = vi.fn(async (n: number) => ({
      number: n,
      state: "open",
      merged: false,
      draft: PRS.find((p) => p.number === n)?.isDraft ?? false,
      mergeable: true,
      mergeableState: "clean",
      headSha: "abc",
    }));
    const service = new PullRequestService(
      asFactory({
        createPullRequestRepository: () =>
          ({ getMergeability }) as unknown as GitHubPullRequestRepository,
      })
    );
    const draftPreview = await service.mergePullRequest({ pullNumber: 1, dryRun: true });
    expect(draftPreview).toMatchObject({
      ok: true,
      value: { wouldMerge: false, reasons: ["Pull request is a draft."] },
    });
    const cleanPreview = await service.mergePullRequest({ pullNumber: 4, dryRun: true });
    expect(cleanPreview).toMatchObject({ ok: true, value: { wouldMerge: true, reasons: [] } });
  });
});
