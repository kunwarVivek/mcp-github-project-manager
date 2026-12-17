import { describe, expect, it, vi } from "vitest";
import { GitHubConfig } from "../../../../../infrastructure/github/GitHubConfig";
import { RepoNotAllowedError } from "../../../../../infrastructure/github/RepoNotAllowedError";
import { BaseGitHubRepository } from "../../../../../infrastructure/github/repositories/BaseRepository";
import { GitHubIssueDependencyRepository } from "../../../../../infrastructure/github/repositories/GitHubIssueDependencyRepository";
import { GitHubIssueRepository } from "../../../../../infrastructure/github/repositories/GitHubIssueRepository";
import { GitHubMilestoneRepository } from "../../../../../infrastructure/github/repositories/GitHubMilestoneRepository";
import { GitHubSubIssueRepository } from "../../../../../infrastructure/github/repositories/GitHubSubIssueRepository";
import { asOctokit } from "../../../../helpers/mockTypes";

/**
 * Node ids name their repository implicitly, so they bypass `forRepo()`. Every
 * mutation path resolves the node's repository first and refuses one outside
 * the allow-list before any write is sent.
 */
describe("GITHUB_REPO_ALLOWLIST holds for node ids", () => {
  const config = GitHubConfig.create("acme", "main", undefined, ["acme/main", "acme/shared"]);

  function fakeGitHub(repoOf: Record<string, string>) {
    const calls: string[] = [];
    const graphql = vi.fn(
      async (query: string, variables: Record<string, unknown> = {}): Promise<unknown> => {
        calls.push(query);
        if (query.includes("NodeRepositories")) {
          return {
            nodes: (variables.ids as string[]).map((id) =>
              repoOf[id] ? { id, repository: { nameWithOwner: repoOf[id] } } : null
            ),
          };
        }
        if (query.includes("mutation")) return { updateIssue: { issue: {} } };
        return { node: null };
      }
    );
    return { octokit: asOctokit({ graphql }), calls, graphql };
  }

  const mutationsOf = (calls: string[]) => calls.filter((q) => /^\s*mutation/.test(q));

  it("refuses to update an issue node of a non-allow-listed repository", async () => {
    const { octokit, calls } = fakeGitHub({ I_evil: "evil/secrets" });
    const repository = new GitHubIssueRepository(octokit, config);

    await expect(repository.update("I_evil", { title: "pwned" })).rejects.toBeInstanceOf(
      RepoNotAllowedError
    );
    expect(mutationsOf(calls)).toHaveLength(0);
  });

  it("refuses a sub-issue link when either node is outside the allow-list", async () => {
    const { octokit, calls } = fakeGitHub({ I_parent: "acme/main", I_evil: "evil/secrets" });
    const repository = new GitHubSubIssueRepository(octokit, config);

    await expect(repository.addSubIssue("I_parent", "I_evil")).rejects.toBeInstanceOf(
      RepoNotAllowedError
    );
    await expect(repository.removeSubIssue("I_evil", "I_parent")).rejects.toBeInstanceOf(
      RepoNotAllowedError
    );
    expect(mutationsOf(calls)).toHaveLength(0);
  });

  it("refuses a blocking dependency on a foreign issue before the mutation", async () => {
    const { octokit, calls } = fakeGitHub({ I_a: "acme/main", I_evil: "evil/secrets" });
    const repository = new GitHubIssueDependencyRepository(octokit, config);

    await expect(repository.addBlocker("I_a", "I_evil")).rejects.toBeInstanceOf(
      RepoNotAllowedError
    );
    expect(mutationsOf(calls)).toHaveLength(0);
  });

  it("refuses to resolve a milestone node of another repository", async () => {
    const { octokit, calls } = fakeGitHub({ MI_evil: "evil/secrets" });
    const repository = new GitHubMilestoneRepository(octokit, config);

    await expect(repository.delete("MI_evil")).rejects.toBeInstanceOf(RepoNotAllowedError);
    expect(calls.filter((q) => !q.includes("NodeRepositories"))).toHaveLength(0);
  });

  it("allows nodes of the configured and allow-listed repositories, resolved with one query", async () => {
    const { octokit, graphql } = fakeGitHub({ I_a: "acme/main", I_b: "Acme/Shared" });
    const repository = new GitHubIssueDependencyRepository(octokit, config);
    graphql.mockImplementationOnce(async () => ({
      nodes: [
        { id: "I_a", repository: { nameWithOwner: "acme/main" } },
        { id: "I_b", repository: { nameWithOwner: "Acme/Shared" } },
      ],
    }));
    graphql.mockImplementationOnce(async () => ({
      addBlockedBy: { blockingIssue: { id: "I_b", number: 2 } },
    }));

    await expect(repository.addBlocker("I_a", "I_b")).resolves.toBeDefined();
    expect(graphql).toHaveBeenCalledTimes(2);
  });

  it("looks node ids up in chunks of at most 100 and still refuses a foreign node in a later chunk", async () => {
    class Probe extends BaseGitHubRepository {
      check(ids: readonly string[]) {
        return this.assertNodesInAllowedRepos(ids);
      }
    }
    const ids = Array.from({ length: 250 }, (_, i) => `I_${i}`);
    const repoOf = Object.fromEntries(ids.map((id) => [id, "acme/main"]));
    repoOf.I_240 = "evil/secrets";
    const { octokit, graphql } = fakeGitHub(repoOf);
    const probe = new Probe(octokit, config);

    await expect(probe.check(ids)).rejects.toBeInstanceOf(RepoNotAllowedError);

    const sizes = graphql.mock.calls.map(([, vars]) => {
      const ids = vars?.ids;
      return Array.isArray(ids) ? ids.length : 0;
    });
    expect(sizes).toEqual([100, 100, 50]);
  });

  it("without an allow-list only the configured repository is accepted", async () => {
    const { octokit } = fakeGitHub({ I_other: "acme/other" });
    const repository = new GitHubIssueDependencyRepository(
      octokit,
      GitHubConfig.create("acme", "main")
    );

    await expect(repository.removeBlocker("I_other", "I_other")).rejects.toBeInstanceOf(
      RepoNotAllowedError
    );
  });
});
