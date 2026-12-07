import { createProjectManagementService } from "../../../../container";
import { GITHUB_OWNER, GITHUB_REPO } from "../../../../env";
import type { ProjectManagementService } from "../../../../services/ProjectManagementService";
import { resolveGitHubAuth } from "../../../github/auth/resolveGitHubAuth";

// The GitHub-backed services are memoized per credential identity (mode + source).
// Reusing one service keeps one Octokit, so the proactive rate-limit budget that
// GitHubRequestExecutor learns per client carries across calls. A token rotated
// within the same tier is still honoured (the GitHubAuth re-reads its tier per
// request); a change of tier, e.g. `auth login` after start, rebuilds the services.
let _pms: { key: string; service: ProjectManagementService } | null = null;

export function getPMS(): ProjectManagementService {
  const auth = resolveGitHubAuth();
  const key = `${auth.mode}:${auth.source}`;
  if (!_pms || _pms.key !== key) {
    _pms = {
      key,
      service: createProjectManagementService(GITHUB_OWNER, GITHUB_REPO, auth),
    };
  }
  return _pms.service;
}

/** Memoizes a service built on the current PMS; rebuilt whenever the PMS is. */
export function memoOnPMS<T>(build: (pms: ProjectManagementService) => T): () => T {
  let cached: { pms: ProjectManagementService; service: T } | null = null;
  return () => {
    const pms = getPMS();
    if (!cached || cached.pms !== pms) {
      cached = { pms, service: build(pms) };
    }
    return cached.service;
  };
}
