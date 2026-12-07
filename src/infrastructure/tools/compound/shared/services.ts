import { container, createProjectManagementService } from "../../../../container";
import type { RepoRef } from "../../../../domain/repo-ref";
import { GITHUB_OWNER, GITHUB_REPO, getRepoAllowList } from "../../../../env";
import type { BriefService } from "../../../../services/briefs";
import type { ProjectSnapshotService } from "../../../../services/insights/ProjectSnapshotService";
import type { ProjectManagementService } from "../../../../services/ProjectManagementService";
import { resolveGitHubAuth } from "../../../github/auth/resolveGitHubAuth";
import { GitHubRepositoryFactory } from "../../../github/GitHubRepositoryFactory";
import { createRepoScopedMemo } from "../../../github/RepoScopedMemo";
import type { RepoScope } from "./repo-scope";

// The GitHub-backed services are memoized per (credential identity, repository):
// the configured repository unless a call names another with `owner`/`repo`.
// Reusing one service keeps one Octokit, so the proactive rate-limit budget that
// GitHubRequestExecutor learns per client carries across calls. A token rotated
// within the same tier is still honoured (the GitHubAuth re-reads its tier per
// request); a change of tier, e.g. `auth login` after start, rebuilds the services.
// A repository outside GITHUB_REPO_ALLOWLIST throws RepoNotAllowedError before any
// client is built, so no request is made.
const configuredRepo: RepoRef = { owner: GITHUB_OWNER, repo: GITHUB_REPO };

/** Resolves `owner`/`repo` as the caller gave them; a missing half falls back to the configured repository. */
function resolveRepo(scope?: RepoScope): RepoRef | undefined {
  if (!scope?.owner && !scope?.repo) return undefined;
  return { owner: scope.owner ?? GITHUB_OWNER, repo: scope.repo ?? GITHUB_REPO };
}

const pmsFor = createRepoScopedMemo<ProjectManagementService>({
  defaultRepo: configuredRepo,
  allowList: getRepoAllowList,
  resolveAuth: resolveGitHubAuth,
  build: (repo, auth) => createProjectManagementService(repo.owner, repo.repo, auth),
});

const factoryFor = createRepoScopedMemo<GitHubRepositoryFactory>({
  defaultRepo: configuredRepo,
  allowList: getRepoAllowList,
  resolveAuth: resolveGitHubAuth,
  build: (repo, auth) => GitHubRepositoryFactory.fromAuth(auth, repo.owner, repo.repo),
});

/** The project-management service for the configured repository, or the one `scope` names. */
export function getPMS(scope?: RepoScope): ProjectManagementService {
  return pmsFor(resolveRepo(scope));
}

/** The repository factory for the configured repository, or the one `scope` names (allow-list enforced). */
export function getRepoFactory(scope?: RepoScope): GitHubRepositoryFactory {
  return factoryFor(resolveRepo(scope));
}

/** Memoizes a service built on a PMS; one per PMS, so rebuilt whenever the PMS is. */
export function memoOnPMS<T>(
  build: (pms: ProjectManagementService) => T
): (scope?: RepoScope) => T {
  const cache = new WeakMap<ProjectManagementService, T>();
  return (scope) => {
    const pms = getPMS(scope);
    let service = cache.get(pms);
    if (service === undefined) {
      service = build(pms);
      cache.set(pms, service);
    }
    return service;
  };
}

/**
 * The project snapshot service the DI container owns. Detectors, briefs, the push
 * scheduler and the AG-UI stream must share this ONE instance: its memo is what saves
 * requests, and an invalidation (a mutation or webhook event) only reaches readers of
 * the same instance.
 */
export function getSnapshotService(): ProjectSnapshotService {
  return container.resolve<ProjectSnapshotService>("ProjectSnapshotService");
}

/** The role-brief service, built on the shared snapshot service. */
export function getBriefService(): BriefService {
  return container.resolve<BriefService>("BriefService");
}
