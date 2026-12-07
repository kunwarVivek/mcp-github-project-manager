import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { GitHubConfig } from "../../../../../infrastructure/github/GitHubConfig";
import { GitHubProjectItemRepository } from "../../../../../infrastructure/github/repositories/GitHubProjectItemRepository";
import type { OctokitInstance } from "../../../../../infrastructure/github/types";
import { partialFake } from "../../../../helpers/aiFakes";

describe("GitHubProjectItemRepository", () => {
  let graphql: Mock;
  let repository: GitHubProjectItemRepository;

  beforeEach(() => {
    graphql = vi.fn();
    repository = new GitHubProjectItemRepository(
      partialFake<OctokitInstance>({ graphql: graphql as never }),
      new GitHubConfig("configured-owner", "configured-repo")
    );
  });

  describe("resolveRepositoryId", () => {
    it("looks up the requested repository, not the configured one", async () => {
      graphql.mockResolvedValueOnce({ repository: { id: "R_kgDOTarget" } });

      const id = await repository.resolveRepositoryId("my-org", "my-repo");

      expect(id).toBe("R_kgDOTarget");
      expect(graphql).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ repoOwner: "my-org", repoName: "my-repo" })
      );
    });

    it("throws when the repository does not exist", async () => {
      graphql.mockResolvedValueOnce({ repository: null });

      await expect(repository.resolveRepositoryId("ghost", "repo")).rejects.toThrow(
        "Repository 'ghost/repo' not found"
      );
    });
  });

  describe("convertDraftIssue", () => {
    it("sends the item and repository ids and maps the converted issue", async () => {
      graphql.mockResolvedValueOnce({
        convertProjectV2DraftIssueItemToIssue: {
          item: {
            id: "PVTI_1",
            content: {
              id: "I_1",
              number: 42,
              title: "Converted",
              url: "https://github.com/my-org/my-repo/issues/42",
              repository: { nameWithOwner: "my-org/my-repo" },
            },
          },
        },
      });

      const result = await repository.convertDraftIssue("PVTI_draft", "R_1");

      expect(graphql).toHaveBeenCalledWith(
        expect.stringContaining("convertProjectV2DraftIssueItemToIssue"),
        expect.objectContaining({ input: { itemId: "PVTI_draft", repositoryId: "R_1" } })
      );
      expect(result).toEqual({
        itemId: "PVTI_1",
        issueId: "I_1",
        issueNumber: 42,
        title: "Converted",
        url: "https://github.com/my-org/my-repo/issues/42",
        repository: "my-org/my-repo",
      });
    });

    it("throws when the item did not become an issue", async () => {
      graphql.mockResolvedValueOnce({
        convertProjectV2DraftIssueItemToIssue: { item: { id: "PVTI_1", content: null } },
      });

      await expect(repository.convertDraftIssue("PVTI_1", "R_1")).rejects.toThrow(
        "was not converted to an issue"
      );
    });
  });

  describe("updateItemPosition", () => {
    it("omits afterId to move the item to the first position", async () => {
      graphql.mockResolvedValueOnce({ updateProjectV2ItemPosition: { items: { nodes: [] } } });

      await repository.updateItemPosition("PVT_1", "PVTI_1");

      const variables = graphql.mock.calls[0][1] as { input: Record<string, unknown> };
      expect(variables.input).toEqual({ projectId: "PVT_1", itemId: "PVTI_1" });
    });

    it("sends afterId when given", async () => {
      graphql.mockResolvedValueOnce({ updateProjectV2ItemPosition: { items: { nodes: [] } } });

      await repository.updateItemPosition("PVT_1", "PVTI_1", "PVTI_0");

      const variables = graphql.mock.calls[0][1] as { input: Record<string, unknown> };
      expect(variables.input).toEqual({ projectId: "PVT_1", itemId: "PVTI_1", afterId: "PVTI_0" });
    });
  });
});

describe("GitHubProjectItemRepository.listAllIssueItems", () => {
  const node = (number: number, fieldValues: unknown[] = []) => ({
    id: `item-${number}`,
    content: {
      number,
      title: `T${number}`,
      state: "OPEN",
      body: null,
      labels: { nodes: [{ name: "x" }] },
    },
    fieldValues: { nodes: fieldValues },
  });

  it("follows cursors so boards larger than one page are read in full", async () => {
    const graphql = vi
      .fn()
      .mockResolvedValueOnce({
        node: { items: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [node(1)] } },
      })
      .mockResolvedValueOnce({
        node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node(2)] } },
      });
    const repository = new GitHubProjectItemRepository(
      partialFake<OctokitInstance>({ graphql: graphql as never }),
      new GitHubConfig("o", "r")
    );

    const items = await repository.listAllIssueItems("proj");

    expect(items.map((i) => i.number)).toEqual([1, 2]);
    expect(graphql).toHaveBeenCalledTimes(2);
    expect(graphql.mock.calls[1][1]).toMatchObject({ projectId: "proj", after: "c1" });
  });

  it("reads the claim state stored on the item and skips drafts", async () => {
    const graphql = vi.fn().mockResolvedValue({
      node: {
        items: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            node(7, [
              { field: { name: "agent_claimed_by" }, text: "agent-a" },
              { field: { name: "agent_status" }, name: "in_progress" },
            ]),
            { id: "draft", content: null, fieldValues: { nodes: [] } },
          ],
        },
      },
    });
    const repository = new GitHubProjectItemRepository(
      partialFake<OctokitInstance>({ graphql: graphql as never }),
      new GitHubConfig("o", "r")
    );

    const items = await repository.listAllIssueItems("proj");

    expect(items).toEqual([
      expect.objectContaining({
        number: 7,
        claimedBy: "agent-a",
        agentStatus: "in_progress",
        body: "",
      }),
    ]);
  });

  it("fails when the project does not exist", async () => {
    const graphql = vi.fn().mockResolvedValue({ node: null });
    const repository = new GitHubProjectItemRepository(
      partialFake<OctokitInstance>({ graphql: graphql as never }),
      new GitHubConfig("o", "r")
    );

    await expect(repository.listAllIssueItems("nope")).rejects.toThrow(/not found/);
  });
});
