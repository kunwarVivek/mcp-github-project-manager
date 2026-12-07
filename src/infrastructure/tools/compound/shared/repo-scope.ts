import { RepoRefSchema } from "../../../../domain/repo-ref";

/**
 * `owner` + `repo` for tools whose actions can target a repository other than
 * the configured one (GITHUB_OWNER/GITHUB_REPO). Spread into a strict input.
 * A repository outside GITHUB_REPO_ALLOWLIST is refused (REPO_NOT_ALLOWED).
 */
export const repoScopeInput = {
  owner: RepoRefSchema.shape.owner
    .optional()
    .describe("Repository owner (defaults to the configured GITHUB_OWNER)"),
  repo: RepoRefSchema.shape.repo
    .optional()
    .describe("Repository name (defaults to the configured GITHUB_REPO)"),
};

/** `owner`/`repo` of a call, each optional; absent halves default to the configured repository. */
export type RepoScope = { owner?: string; repo?: string };

/** The repository scope of any action's args (those without `owner`/`repo` yield an empty scope). */
export function repoScopeOf(args: object): RepoScope {
  const { owner, repo } = args as RepoScope;
  return { owner, repo };
}

/** `owner`/`repo` exactly as the caller gave them (absent keys omitted), for `nextAction` arguments that stay in the same repository. */
export function repoScopeArgs(scope: RepoScope): RepoScope {
  return {
    ...(scope.owner ? { owner: scope.owner } : {}),
    ...(scope.repo ? { repo: scope.repo } : {}),
  };
}
