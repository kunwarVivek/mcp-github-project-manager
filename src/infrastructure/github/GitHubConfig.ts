import type { RepoAllowList } from "../../domain/repo-ref";

export class GitHubConfig {
  #owner: string;
  #repo: string;
  #projectId?: string;
  #repoAllowList?: RepoAllowList;

  /**
   * `repoAllowList` is every repository (`owner/repo`, `owner/*`) a node id read
   * through this config may belong to; undefined means only `owner/repo`.
   */
  constructor(owner: string, repo: string, projectId?: string, repoAllowList?: RepoAllowList) {
    if (!owner) throw new Error("Owner is required");
    if (!repo) throw new Error("Repository is required");

    this.#owner = owner;
    this.#repo = repo;
    this.#projectId = projectId;
    this.#repoAllowList = repoAllowList;

    // Make properties read-only but accessible
    Object.defineProperties(this, {
      owner: {
        get: () => this.#owner,
        enumerable: true,
        configurable: false,
      },
      repo: {
        get: () => this.#repo,
        enumerable: true,
        configurable: false,
      },
      projectId: {
        get: () => this.#projectId,
        enumerable: true,
        configurable: false,
      },
      repoAllowList: {
        get: () => this.#repoAllowList,
        enumerable: true,
        configurable: false,
      },
    });
  }

  static create(
    owner: string,
    repo: string,
    projectId?: string,
    repoAllowList?: RepoAllowList
  ): GitHubConfig {
    return new GitHubConfig(owner, repo, projectId, repoAllowList);
  }
}

// Add type declarations for the getters
declare module "./GitHubConfig" {
  interface GitHubConfig {
    readonly owner: string;
    readonly repo: string;
    readonly projectId?: string;
    readonly repoAllowList?: RepoAllowList;
  }
}
