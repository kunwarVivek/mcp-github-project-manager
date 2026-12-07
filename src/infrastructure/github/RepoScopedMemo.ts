import type { RepoAllowList, RepoRef } from "../../domain/repo-ref";
import { isRepoAllowed } from "../../domain/repo-ref";
import type { GitHubAuth } from "./auth/GitHubAuth";
import { RepoNotAllowedError } from "./GitHubRepositoryFactory";

export interface RepoScopedMemoOptions<T> {
  /** The configured repository; used when a call names none, always allowed. */
  defaultRepo: RepoRef;
  /** Extra allowed repositories (`owner/repo`, `owner/*`); read per call so config changes apply. */
  allowList: () => RepoAllowList;
  /** Current credential; its identity (mode + source) keys the memo. */
  resolveAuth: () => GitHubAuth;
  /** Builds the service for one repository. Called at most once per (identity, repo). */
  build: (repo: RepoRef, auth: GitHubAuth) => T;
}

/**
 * Returns `(repo?) => T`: one service per (credential identity, repository),
 * so each Octokit keeps its rate-limit budget across calls. A repository
 * outside the allow-list throws `RepoNotAllowedError` before `build` runs, so
 * no client exists and no request is made. A change of credential identity
 * (e.g. `auth login` after start) rebuilds every service.
 */
export function createRepoScopedMemo<T>(options: RepoScopedMemoOptions<T>): (repo?: RepoRef) => T {
  let identity: string | undefined;
  let cache = new Map<string, T>();
  return (repo) => {
    const target = repo ?? options.defaultRepo;
    const allowed = [
      `${options.defaultRepo.owner}/${options.defaultRepo.repo}`,
      ...options.allowList(),
    ];
    if (!isRepoAllowed(allowed, target)) throw new RepoNotAllowedError(target);
    const auth = options.resolveAuth();
    const key = `${auth.mode}:${auth.source}`;
    if (key !== identity) {
      identity = key;
      cache = new Map();
    }
    const repoKey = `${target.owner}/${target.repo}`.toLowerCase();
    let service = cache.get(repoKey);
    if (service === undefined) {
      service = options.build(target, auth);
      cache.set(repoKey, service);
    }
    return service;
  };
}
