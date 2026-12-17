import type { RestEndpointMethodTypes } from "@octokit/rest";
import { restHasNext } from "../../../domain/contract";
import { BaseGitHubRepository } from "./BaseRepository";

type Pulls = RestEndpointMethodTypes["pulls"];
type CreateParams = Pulls["create"]["parameters"];
type GetParams = Pulls["get"]["parameters"];
type UpdateParams = Pulls["update"]["parameters"];
type MergeParams = Pulls["merge"]["parameters"];
type CreateReviewParams = Pulls["createReview"]["parameters"];

/** A pull request as lists show it by default. */
export interface PullRequestSummary {
  number: number;
  title: string;
  state: string;
  draft: boolean;
  user: string;
  url: string;
}

export interface PullRequestDetails extends PullRequestSummary {
  body: string;
  head: string;
  base: string;
  merged: boolean;
  updatedAt: string;
}

/** What GitHub says about merging a pull request right now. */
export interface PullRequestMergeability {
  number: number;
  state: string;
  merged: boolean;
  draft: boolean;
  /** null while GitHub is still computing it. */
  mergeable: boolean | null;
  mergeableState: string;
  headSha: string;
  /** The commit a merged pull request produced; null until it is merged. */
  mergeCommitSha: string | null;
}

export interface PullRequestReview {
  id: number;
  user: string;
  state: string;
  body: string;
}

/** REST access to pull requests of the configured repository. */
export class GitHubPullRequestRepository extends BaseGitHubRepository {
  async create(data: {
    title: string;
    body?: string;
    head: string;
    base: string;
    draft?: boolean;
  }): Promise<{ number: number; id: number; title: string; state: string; url: string }> {
    const pr = await this.rest((params: CreateParams) => this.octokit.rest.pulls.create(params), {
      title: data.title,
      body: data.body || "",
      head: data.head,
      base: data.base,
      draft: data.draft || false,
    });

    return {
      number: pr.number,
      id: pr.id,
      title: pr.title,
      state: pr.state,
      url: pr.html_url,
    };
  }

  async get(pullNumber: number): Promise<PullRequestDetails> {
    const pr = await this.rest(
      (params: GetParams) => this.octokit.rest.pulls.get(params),
      { pull_number: pullNumber },
      { idempotent: true }
    );

    return {
      number: pr.number,
      title: pr.title,
      state: pr.state,
      draft: pr.draft ?? false,
      body: pr.body || "",
      head: pr.head.ref,
      base: pr.base.ref,
      user: pr.user?.login || "unknown",
      merged: pr.merged,
      url: pr.html_url,
      updatedAt: pr.updated_at,
    };
  }

  async getMergeability(pullNumber: number): Promise<PullRequestMergeability> {
    const pr = await this.rest(
      (params: GetParams) => this.octokit.rest.pulls.get(params),
      { pull_number: pullNumber },
      { idempotent: true }
    );
    return {
      number: pr.number,
      state: pr.state,
      merged: pr.merged,
      draft: pr.draft ?? false,
      mergeable: pr.mergeable,
      mergeableState: pr.mergeable_state,
      headSha: pr.head.sha,
      mergeCommitSha: pr.merge_commit_sha,
    };
  }

  /**
   * One page of pull requests (full entities). `hasNext` comes from the `Link`
   * header and is undefined when GitHub sent none.
   */
  async listPage(options: {
    state: "open" | "closed" | "all";
    page: number;
    perPage: number;
  }): Promise<{ items: PullRequestDetails[]; hasNext?: boolean }> {
    const response = await this.executor.run(
      "rest",
      () =>
        this.octokit.rest.pulls.list({
          owner: this.owner,
          repo: this.repo,
          state: options.state,
          per_page: options.perPage,
          page: options.page,
        }),
      "listing pull requests",
      { idempotent: true }
    );
    return {
      items: response.data.map((pr) => ({
        number: pr.number,
        title: pr.title,
        state: pr.state,
        draft: pr.draft ?? false,
        body: pr.body || "",
        head: pr.head.ref,
        base: pr.base.ref,
        user: pr.user?.login || "unknown",
        merged: pr.merged_at != null,
        url: pr.html_url,
        updatedAt: pr.updated_at,
      })),
      hasNext: restHasNext(response.headers?.link),
    };
  }

  async update(
    pullNumber: number,
    data: { title?: string; body?: string; state?: "open" | "closed" }
  ): Promise<{ number: number; title: string; state: string; url: string }> {
    const pr = await this.rest((params: UpdateParams) => this.octokit.rest.pulls.update(params), {
      pull_number: pullNumber,
      title: data.title,
      body: data.body,
      state: data.state,
    });

    return { number: pr.number, title: pr.title, state: pr.state, url: pr.html_url };
  }

  async merge(
    pullNumber: number,
    data: {
      mergeMethod?: "merge" | "squash" | "rebase";
      commitTitle?: string;
      commitMessage?: string;
      /** Head SHA the caller reviewed; GitHub refuses (409) when the head moved. */
      sha?: string;
    }
  ): Promise<{ merged: boolean; message: string; sha: string }> {
    const result = await this.rest((params: MergeParams) => this.octokit.rest.pulls.merge(params), {
      pull_number: pullNumber,
      merge_method: data.mergeMethod || "merge",
      commit_title: data.commitTitle,
      commit_message: data.commitMessage,
      sha: data.sha,
    });

    return { merged: result.merged, message: result.message, sha: result.sha };
  }

  async listReviewsPage(
    pullNumber: number,
    options: { page: number; perPage: number }
  ): Promise<{ items: PullRequestReview[]; hasNext?: boolean }> {
    const response = await this.executor.run(
      "rest",
      () =>
        this.octokit.rest.pulls.listReviews({
          owner: this.owner,
          repo: this.repo,
          pull_number: pullNumber,
          per_page: options.perPage,
          page: options.page,
        }),
      "listing pull request reviews",
      { idempotent: true }
    );
    return {
      items: response.data.map((review) => ({
        id: review.id,
        user: review.user?.login || "unknown",
        state: review.state,
        body: review.body || "",
      })),
      hasNext: restHasNext(response.headers?.link),
    };
  }

  async createReview(
    pullNumber: number,
    data: {
      body?: string;
      event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
      comments?: Array<{ path: string; position?: number; body: string }>;
    }
  ): Promise<PullRequestReview> {
    const review = await this.rest(
      (params: CreateReviewParams) => this.octokit.rest.pulls.createReview(params),
      {
        pull_number: pullNumber,
        body: data.body,
        event: data.event,
        comments: data.comments,
      }
    );

    return {
      id: review.id,
      user: review.user?.login || "unknown",
      state: review.state,
      body: review.body || "",
    };
  }
}
