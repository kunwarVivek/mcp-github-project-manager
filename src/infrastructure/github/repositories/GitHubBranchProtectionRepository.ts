import type { RestEndpointMethodTypes } from "@octokit/rest";
import { restHasNext } from "../../../domain/contract";
import { BaseGitHubRepository } from "./BaseRepository";

type UpdateParams = RestEndpointMethodTypes["repos"]["updateBranchProtection"]["parameters"];

/** A branch of the repository. */
export interface BranchInfo {
  name: string;
  protected: boolean;
  commitSha: string;
}

interface Enabled {
  enabled?: boolean;
}

interface Actor {
  login?: string;
  slug?: string;
}

interface RawActors {
  users?: Actor[];
  teams?: Actor[];
  apps?: Actor[];
}

/** The branch protection payload as `GET .../protection` returns it (only what the service reads). */
export interface RawBranchProtection {
  required_status_checks?: {
    strict?: boolean;
    contexts?: string[];
    checks?: Array<{ context: string; app_id?: number | null }>;
  } | null;
  enforce_admins?: Enabled | null;
  required_pull_request_reviews?: {
    dismissal_restrictions?: RawActors;
    dismiss_stale_reviews?: boolean;
    require_code_owner_reviews?: boolean;
    required_approving_review_count?: number;
    require_last_push_approval?: boolean;
    bypass_pull_request_allowances?: RawActors;
  } | null;
  restrictions?: RawActors | null;
  required_linear_history?: Enabled;
  allow_force_pushes?: Enabled;
  allow_deletions?: Enabled;
  block_creations?: Enabled;
  required_conversation_resolution?: Enabled;
  lock_branch?: Enabled;
  allow_fork_syncing?: Enabled;
}

/** REST access to branches and branch protection of the configured repository. */
export class GitHubBranchProtectionRepository extends BaseGitHubRepository {
  private scope(branch: string) {
    return { owner: this.owner, repo: this.repo, branch };
  }

  /** Throws a 404 error for an unprotected branch ("Branch not protected") and for an unknown one. */
  async getProtection(branch: string): Promise<RawBranchProtection> {
    const response = await this.executor.run(
      "rest",
      () => this.octokit.rest.repos.getBranchProtection(this.scope(branch)),
      `getting protection of branch ${branch}`,
      { idempotent: true }
    );
    return response.data as RawBranchProtection;
  }

  /** Replaces the protection of `branch` with `rules` (GitHub's full-replace PUT) and returns the result. */
  async updateProtection(
    branch: string,
    rules: Record<string, unknown>
  ): Promise<RawBranchProtection> {
    const response = await this.executor.run(
      "rest",
      () =>
        this.octokit.rest.repos.updateBranchProtection({
          ...this.scope(branch),
          ...rules,
        } as unknown as UpdateParams),
      `updating protection of branch ${branch}`,
      { idempotent: true }
    );
    return response.data as RawBranchProtection;
  }

  async deleteProtection(branch: string): Promise<void> {
    await this.executor.run(
      "rest",
      () => this.octokit.rest.repos.deleteBranchProtection(this.scope(branch)),
      `removing protection of branch ${branch}`,
      { idempotent: false }
    );
  }

  async listBranchesPage(options: {
    protectedOnly?: boolean;
    page: number;
    perPage: number;
  }): Promise<{ items: BranchInfo[]; hasNext?: boolean }> {
    const response = await this.executor.run(
      "rest",
      () =>
        this.octokit.rest.repos.listBranches({
          owner: this.owner,
          repo: this.repo,
          protected: options.protectedOnly,
          per_page: options.perPage,
          page: options.page,
        }),
      "listing branches",
      { idempotent: true }
    );
    return {
      items: response.data.map((b) => ({
        name: b.name,
        protected: b.protected,
        commitSha: b.commit.sha,
      })),
      hasNext: restHasNext(response.headers?.link),
    };
  }
}
