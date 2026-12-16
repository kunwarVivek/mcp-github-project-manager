import type { RepoRef } from "../../domain/repo-ref";
import { formatRepoRef } from "../../domain/repo-ref";

/** Name of the setting that governs which repositories a call may target. */
export const REPO_ALLOWLIST_SETTING = "GITHUB_REPO_ALLOWLIST";

/** A call targeted a repository outside the configured allow-list. */
export class RepoNotAllowedError extends Error {
  readonly code = "REPO_NOT_ALLOWED";
  constructor(readonly repo: RepoRef) {
    super(
      `Repository ${formatRepoRef(repo)} is not allowed. Add it ('owner/repo' or 'owner/*') to ${REPO_ALLOWLIST_SETTING} to target it.`
    );
    this.name = "RepoNotAllowedError";
  }
}
