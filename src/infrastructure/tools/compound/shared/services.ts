import { createProjectManagementService } from "../../../../container";
import type { RepoRef } from "../../../../domain/repo-ref";
import { GITHUB_OWNER, GITHUB_REPO, getRepoAllowList } from "../../../../env";
import { UnpaidDebitLedger } from "../../../../services/agent/UnpaidDebitLedger";
import { BriefService } from "../../../../services/briefs";
import { ProjectSnapshotService } from "../../../../services/insights/ProjectSnapshotService";
import type { ProjectManagementService } from "../../../../services/ProjectManagementService";
import { AgentStore } from "../../../agent/AgentStore";
import { resolveGitHubAuth } from "../../../github/auth/resolveGitHubAuth";
import { GitHubRepositoryFactory } from "../../../github/GitHubRepositoryFactory";
import { createRepoScopedMemo } from "../../../github/RepoScopedMemo";
import { GitHubProjectSnapshotRepository } from "../../../github/repositories/GitHubProjectSnapshotRepository";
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

// The snapshot service memoizes one bounded project read for a short TTL; briefs and
// detectors must share the instance for that memo to save requests. Like the PMS it is
// rebuilt only when the credential identity changes.
let _insights: { key: string; snapshots: ProjectSnapshotService; briefs: BriefService } | null =
  null;

function insights(): { snapshots: ProjectSnapshotService; briefs: BriefService } {
  const auth = resolveGitHubAuth();
  const key = `${auth.mode}:${auth.source}`;
  if (!_insights || _insights.key !== key) {
    const factory = GitHubRepositoryFactory.fromAuth(auth, GITHUB_OWNER, GITHUB_REPO);
    const snapshots = new ProjectSnapshotService(
      new GitHubProjectSnapshotRepository(factory.getOctokit(), factory.getConfig()),
      new AgentStore(factory),
      UnpaidDebitLedger.shared()
    );
    _insights = { key, snapshots, briefs: new BriefService({ snapshots }) };
  }
  return _insights;
}

/** The shared project snapshot service (one memoized read per project per TTL window). */
export function getSnapshotService(): ProjectSnapshotService {
  return insights().snapshots;
}

/** The role-brief service, built on the shared snapshot service. */
export function getBriefService(): BriefService {
  return insights().briefs;
}
