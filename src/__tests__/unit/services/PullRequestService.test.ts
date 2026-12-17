import { beforeEach, describe, expect, it, type Mocked, vi } from "vitest";
import { DomainError, GitHubApiError, RateLimitError } from "../../../domain/errors";
import type {
  GitHubPullRequestRepository,
  PullRequestDetails,
} from "../../../infrastructure/github/repositories/GitHubPullRequestRepository";
import { PullRequestService } from "../../../services/PullRequestService";
import { asFactory } from "../../helpers/mockTypes";

const pr = (number: number): PullRequestDetails => ({
  number,
  title: `PR ${number}`,
  state: "open",
  draft: false,
  body: "",
  head: "f",
  base: "m",
  user: "alice",
  merged: false,
  url: "u",
  updatedAt: "2026-01-01T00:00:00Z",
});

const openMergeable = {
  number: 2,
  state: "open",
  merged: false,
  draft: false,
  mergeable: true,
  mergeableState: "clean",
  headSha: "h1",
  mergeCommitSha: null,
};
const alreadyMerged = {
  ...openMergeable,
  state: "closed",
  merged: true,
  mergeable: null,
  mergeableState: "unknown",
  mergeCommitSha: "d437e96",
};

describe("PullRequestService", () => {
  let service: PullRequestService;
  let prRepo: Mocked<GitHubPullRequestRepository>;

  beforeEach(() => {
    prRepo = {
      create: vi.fn(),
      get: vi.fn(),
      getMergeability: vi.fn(),
      listPage: vi.fn(),
      update: vi.fn(),
      merge: vi.fn(),
      listReviewsPage: vi.fn(),
      createReview: vi.fn(),
    } as unknown as Mocked<GitHubPullRequestRepository>;
    service = new PullRequestService(asFactory({ createPullRequestRepository: () => prRepo }));
  });

  it("creates a pull request through the repository", async () => {
    const created = { number: 1, id: 100, title: "Feature", state: "open", url: "u" };
    prRepo.create.mockResolvedValueOnce(created);

    const data = { title: "Feature", head: "feature", base: "main" };
    expect(await service.createPullRequest(data)).toEqual({ ok: true, value: created });
    expect(prRepo.create).toHaveBeenCalledWith(data);
  });

  it("answers a create GitHub rejects (no commits between branches) as a typed refusal", async () => {
    prRepo.create.mockRejectedValueOnce(
      new GitHubApiError("Validation error: No commits between main and f", 422)
    );

    expect(await service.createPullRequest({ title: "t", head: "f", base: "main" })).toMatchObject({
      ok: false,
      code: "VALIDATION_FAILED",
    });
  });

  it("lists open pull requests by default and follows the cursor page by page", async () => {
    prRepo.listPage
      .mockResolvedValueOnce({ items: [pr(1), pr(2)], hasNext: true })
      .mockResolvedValueOnce({ items: [pr(3)], hasNext: false });

    const first = await service.listPullRequestsPage({ limit: 2 });
    const second = await service.listPullRequestsPage({
      limit: 2,
      cursor: first.pageInfo.nextCursor,
    });

    expect(prRepo.listPage).toHaveBeenNthCalledWith(1, { state: "open", page: 1, perPage: 2 });
    expect(prRepo.listPage).toHaveBeenNthCalledWith(2, { state: "open", page: 2, perPage: 2 });
    expect([...first.items, ...second.items].map((p) => p.number)).toEqual([1, 2, 3]);
    expect(second.pageInfo.hasMore).toBe(false);
  });

  it("rejects a cursor that is not one of ours instead of restarting from page 1", async () => {
    await expect(service.listPullRequestsPage({ cursor: "bogus" })).rejects.toThrow(
      /Invalid cursor/
    );
    expect(prRepo.listPage).not.toHaveBeenCalled();
  });

  describe("mergePullRequest", () => {
    it("merges and reports the merge commit", async () => {
      prRepo.getMergeability.mockResolvedValueOnce(openMergeable);
      prRepo.merge.mockResolvedValueOnce({ merged: true, message: "Merged", sha: "abc" });

      const result = await service.mergePullRequest({ pullNumber: 2, mergeMethod: "squash" });

      expect(result).toEqual({
        ok: true,
        value: { dryRun: false, merged: true, sha: "abc", message: "Merged" },
      });
      expect(prRepo.merge).toHaveBeenCalledWith(
        2,
        expect.objectContaining({ mergeMethod: "squash" })
      );
    });

    it("a dry run explains what blocks the merge and never merges", async () => {
      prRepo.getMergeability.mockResolvedValueOnce({
        number: 2,
        state: "open",
        merged: false,
        draft: true,
        mergeable: false,
        mergeableState: "dirty",
        headSha: "h1",
        mergeCommitSha: null,
      });

      const result = await service.mergePullRequest({ pullNumber: 2, dryRun: true, sha: "h0" });

      expect(result.ok && result.value).toMatchObject({
        dryRun: true,
        merged: false,
        wouldMerge: false,
        headSha: "h1",
      });
      const reasons = result.ok && result.value.dryRun ? result.value.reasons.join(" ") : "";
      expect(reasons).toMatch(/draft/i);
      expect(reasons).toMatch(/dirty/);
      expect(reasons).toMatch(/Head moved/);
      expect(prRepo.merge).not.toHaveBeenCalled();
    });

    it("a dry run of a clean pull request says it would merge", async () => {
      prRepo.getMergeability.mockResolvedValueOnce({
        number: 2,
        state: "open",
        merged: false,
        draft: false,
        mergeable: true,
        mergeableState: "clean",
        headSha: "h1",
        mergeCommitSha: null,
      });

      const result = await service.mergePullRequest({ pullNumber: 2, dryRun: true });

      expect(result.ok && result.value).toMatchObject({ wouldMerge: true, reasons: [] });
    });

    it("refuses to merge an already-merged pull request: GitHub would answer a repeat merge with success", async () => {
      prRepo.getMergeability.mockResolvedValueOnce(alreadyMerged);

      const result = await service.mergePullRequest({ pullNumber: 2, mergeMethod: "squash" });

      expect(result).toMatchObject({ ok: false, code: "NOT_MERGEABLE" });
      expect(!result.ok && result.message).toMatch(/already merged.*d437e96/);
      expect(prRepo.merge).not.toHaveBeenCalled();
    });

    it("a dry run of an already-merged pull request says it would not merge", async () => {
      prRepo.getMergeability.mockResolvedValueOnce(alreadyMerged);

      const result = await service.mergePullRequest({ pullNumber: 2, dryRun: true });

      expect(result.ok && result.value).toMatchObject({
        dryRun: true,
        merged: false,
        wouldMerge: false,
      });
      expect(result.ok && result.value.dryRun && result.value.reasons.join(" ")).toMatch(
        /already merged/i
      );
      expect(prRepo.merge).not.toHaveBeenCalled();
    });

    it("answers a pull request GitHub will not merge (405) as NOT_MERGEABLE", async () => {
      prRepo.getMergeability.mockResolvedValueOnce(openMergeable);
      prRepo.merge.mockRejectedValueOnce(new GitHubApiError("Pull Request is not mergeable", 405));

      expect(await service.mergePullRequest({ pullNumber: 1 })).toMatchObject({
        ok: false,
        code: "NOT_MERGEABLE",
      });
    });

    it("answers a moved head (409) as HEAD_CHANGED", async () => {
      prRepo.getMergeability.mockResolvedValueOnce(openMergeable);
      prRepo.merge.mockRejectedValueOnce(new GitHubApiError("Head branch was modified", 409));

      expect(await service.mergePullRequest({ pullNumber: 1, sha: "old" })).toMatchObject({
        ok: false,
        code: "HEAD_CHANGED",
      });
      expect(prRepo.merge).toHaveBeenCalledWith(1, expect.objectContaining({ sha: "old" }));
    });

    it("keeps real failures as errors, not refusals", async () => {
      prRepo.getMergeability.mockResolvedValueOnce(openMergeable);
      prRepo.merge.mockRejectedValueOnce(new RateLimitError("rate limited"));

      await expect(service.mergePullRequest({ pullNumber: 1 })).rejects.toThrow(DomainError);
    });
  });

  describe("createPullRequestReview", () => {
    it("approves without a body", async () => {
      prRepo.createReview.mockResolvedValueOnce({ id: 1, user: "a", state: "APPROVED", body: "" });

      const result = await service.createPullRequestReview({ pullNumber: 4, event: "APPROVE" });

      expect(result.ok).toBe(true);
      expect(prRepo.createReview).toHaveBeenCalledWith(
        4,
        expect.objectContaining({ event: "APPROVE" })
      );
    });

    it("refuses REQUEST_CHANGES without anything to say before calling GitHub", async () => {
      const result = await service.createPullRequestReview({
        pullNumber: 4,
        event: "REQUEST_CHANGES",
        body: "  ",
      });

      expect(result).toMatchObject({ ok: false, code: "BODY_REQUIRED" });
      expect(prRepo.createReview).not.toHaveBeenCalled();
    });

    it("accepts inline comments as the content of a COMMENT review", async () => {
      prRepo.createReview.mockResolvedValueOnce({ id: 2, user: "a", state: "COMMENTED", body: "" });

      const result = await service.createPullRequestReview({
        pullNumber: 4,
        event: "COMMENT",
        comments: [{ path: "a.ts", body: "nit" }],
      });

      expect(result.ok).toBe(true);
    });

    it("answers GitHub's refusal (e.g. approving your own PR) as REVIEW_REJECTED", async () => {
      prRepo.createReview.mockRejectedValueOnce(
        new GitHubApiError("Can not approve your own pull request", 422)
      );

      expect(
        await service.createPullRequestReview({ pullNumber: 4, event: "APPROVE" })
      ).toMatchObject({ ok: false, code: "REVIEW_REJECTED" });
    });
  });

  it("lists reviews page by page", async () => {
    prRepo.listReviewsPage.mockResolvedValueOnce({
      items: [{ id: 1, user: "a", state: "APPROVED", body: "" }],
      hasNext: false,
    });

    const page = await service.listPullRequestReviewsPage({ pullNumber: 3, limit: 10 });

    expect(prRepo.listReviewsPage).toHaveBeenCalledWith(3, { page: 1, perPage: 10 });
    expect(page.items).toHaveLength(1);
  });
});
