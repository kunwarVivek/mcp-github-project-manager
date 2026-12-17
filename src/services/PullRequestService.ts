import { type ListResult, listFromRestPage, restPageFromCursor } from "../domain/contract";
import { assessMergeability } from "../domain/pull-requests/mergeability";
import type { GitHubRepositoryFactory } from "../infrastructure/github/GitHubRepositoryFactory";
import type {
  GitHubPullRequestRepository,
  PullRequestDetails,
  PullRequestReview,
} from "../infrastructure/github/repositories/GitHubPullRequestRepository";
import { type Attempt, attempt } from "./utils/refusal";
import { safeCall } from "./utils/safeCall";

export type MergeMethod = "merge" | "squash" | "rebase";

/** Outcome of a merge (or of its dry run). A refusal is `ok:false` with a stable code. */
export type MergeResult = Attempt<
  | { dryRun: false; merged: true; sha: string; message: string }
  | { dryRun: true; merged: false; wouldMerge: boolean; reasons: string[]; headSha: string }
>;

/**
 * Service for managing GitHub pull requests.
 *
 * Handles:
 * - Creating pull requests (draft or ready for review)
 * - Getting pull request details
 * - Listing pull requests with state filtering, one page at a time
 * - Updating pull request properties (title, body, state)
 * - Merging pull requests (merge, squash, rebase), with a dry run
 * - Managing pull request reviews (list, create with approval/changes)
 *
 * Expected GitHub refusals (not mergeable, head moved, validation) come back as
 * typed failures; anything else is thrown in the MCP error contract.
 *
 * Can be instantiated directly with a GitHubRepositoryFactory or via dependency injection.
 */
export class PullRequestService {
  private readonly factory: GitHubRepositoryFactory;

  constructor(factory: GitHubRepositoryFactory) {
    this.factory = factory;
  }

  private get pullRequestRepo(): GitHubPullRequestRepository {
    return this.factory.createPullRequestRepository();
  }

  async createPullRequest(data: {
    title: string;
    body?: string;
    head: string;
    base: string;
    draft?: boolean;
  }): Promise<Attempt<{ number: number; id: number; title: string; state: string; url: string }>> {
    return attempt(() => this.pullRequestRepo.create(data));
  }

  async getPullRequest(data: { pullNumber: number }): Promise<PullRequestDetails> {
    return safeCall(async () => this.pullRequestRepo.get(data.pullNumber));
  }

  /** One page of pull requests as full entities; `cursor` is a previous page's `nextCursor`. */
  async listPullRequestsPage(
    data: { state?: "open" | "closed" | "all"; limit?: number; cursor?: string } = {}
  ): Promise<ListResult<PullRequestDetails>> {
    return safeCall(async () => {
      const perPage = data.limit ?? 30;
      const page = restPageFromCursor(data.cursor);
      const result = await this.pullRequestRepo.listPage({
        state: data.state ?? "open",
        page,
        perPage,
      });
      return listFromRestPage(result.items, { page, perPage, hasNext: result.hasNext });
    });
  }

  async updatePullRequest(data: {
    pullNumber: number;
    title?: string;
    body?: string;
    state?: "open" | "closed";
  }): Promise<Attempt<{ number: number; title: string; state: string; url: string }>> {
    return attempt(() => this.pullRequestRepo.update(data.pullNumber, data));
  }

  /**
   * Merges a pull request. With `dryRun` nothing is merged: GitHub's current
   * verdict (state, draft, conflicts, required checks) is reported with the reasons
   * a real merge would be refused. A real merge GitHub refuses is NOT_MERGEABLE (405)
   * or HEAD_CHANGED (409, the head no longer matches `sha`). A pull request that is
   * already merged is NOT_MERGEABLE too, decided here: GitHub answers a repeat merge with
   * success, which would report a merge that did not happen.
   */
  async mergePullRequest(data: {
    pullNumber: number;
    mergeMethod?: MergeMethod;
    commitTitle?: string;
    commitMessage?: string;
    sha?: string;
    dryRun?: boolean;
  }): Promise<MergeResult> {
    if (data.dryRun) {
      return attempt(async () => {
        const m = await this.pullRequestRepo.getMergeability(data.pullNumber);
        const reasons = assessMergeability({
          state: m.merged ? "merged" : m.state === "open" ? "open" : "closed",
          draft: m.draft,
          mergeable: m.mergeable,
          mergeableState: m.mergeableState,
        }).blockers.map((b) => b.reason);
        if (data.sha !== undefined && data.sha !== m.headSha) {
          reasons.push(`Head moved: expected ${data.sha}, found ${m.headSha}.`);
        }
        return {
          dryRun: true as const,
          merged: false as const,
          wouldMerge: reasons.length === 0,
          reasons,
          headSha: m.headSha,
        };
      });
    }
    const current = await attempt(() => this.pullRequestRepo.getMergeability(data.pullNumber));
    if (!current.ok) return current;
    if (current.value.merged) {
      const at = current.value.mergeCommitSha ? ` as ${current.value.mergeCommitSha}` : "";
      return {
        ok: false,
        code: "NOT_MERGEABLE",
        message: `Pull request #${data.pullNumber} is already merged${at}; there is nothing to merge.`,
      };
    }
    return attempt(
      async () => {
        const merged = await this.pullRequestRepo.merge(data.pullNumber, data);
        return {
          dryRun: false as const,
          merged: true as const,
          sha: merged.sha,
          message: merged.message,
        };
      },
      { 405: "NOT_MERGEABLE", 409: "HEAD_CHANGED" }
    );
  }

  async listPullRequestReviewsPage(data: {
    pullNumber: number;
    limit?: number;
    cursor?: string;
  }): Promise<ListResult<PullRequestReview>> {
    return safeCall(async () => {
      const perPage = data.limit ?? 30;
      const page = restPageFromCursor(data.cursor);
      const result = await this.pullRequestRepo.listReviewsPage(data.pullNumber, {
        page,
        perPage,
      });
      return listFromRestPage(result.items, { page, perPage, hasNext: result.hasNext });
    });
  }

  /**
   * Submits a review. REQUEST_CHANGES and COMMENT need something to say (a body
   * or inline comments); a refusal such as approving one's own pull request is
   * REVIEW_REJECTED.
   */
  async createPullRequestReview(data: {
    pullNumber: number;
    body?: string;
    event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
    comments?: Array<{ path: string; position?: number; body: string }>;
  }): Promise<Attempt<PullRequestReview>> {
    const hasContent = Boolean(data.body?.trim()) || (data.comments?.length ?? 0) > 0;
    if (data.event !== "APPROVE" && !hasContent) {
      return {
        ok: false,
        code: "BODY_REQUIRED",
        message: `A ${data.event} review needs a body or inline comments.`,
      };
    }
    return attempt(() => this.pullRequestRepo.createReview(data.pullNumber, data), {
      422: "REVIEW_REJECTED",
    });
  }
}
