import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { GitHubConfig } from "../../../../../infrastructure/github/GitHubConfig";
import { GitHubDraftIssueRepository } from "../../../../../infrastructure/github/repositories/GitHubDraftIssueRepository";
import { asOctokit, type GraphqlFn } from "../../../../helpers/mockTypes";

describe("GitHubDraftIssueRepository", () => {
  let repository: GitHubDraftIssueRepository;
  let graphql: Mock<GraphqlFn>;

  beforeEach(() => {
    graphql = vi.fn<GraphqlFn>();
    repository = new GitHubDraftIssueRepository(
      asOctokit({ graphql }),
      new GitHubConfig("testOwner", "testRepo")
    );
  });

  it("creates a draft and returns both the project item id and the draft issue id", async () => {
    graphql.mockResolvedValueOnce({
      addProjectV2DraftIssue: {
        projectItem: { id: "PVTI_1", content: { id: "DI_1", title: "T", body: "" } },
      },
    });

    const result = await repository.create({ projectId: "project-1", title: "T" });

    expect(result).toEqual({ itemId: "PVTI_1", draftIssueId: "DI_1", title: "T", body: "" });
    const [query, variables] = graphql.mock.calls[0];
    // GitHub's payload field is `projectItem`; `projectV2Item` fails schema validation.
    expect(query).toContain("projectItem");
    expect(query).not.toContain("projectV2Item");
    expect(variables).toEqual(
      expect.objectContaining({
        input: { projectId: "project-1", title: "T", body: "", assigneeIds: [] },
      })
    );
  });

  it("updates only the supplied draft issue fields", async () => {
    graphql.mockResolvedValueOnce({
      updateProjectV2DraftIssue: { draftIssue: { id: "DI_1", title: "New", body: "b" } },
    });

    const result = await repository.update({ draftIssueId: "DI_1", title: "New" });

    expect(result).toEqual({ draftIssueId: "DI_1", title: "New", body: "b" });
    const [, variables] = graphql.mock.calls[0];
    expect(variables).toEqual(
      expect.objectContaining({ input: { draftIssueId: "DI_1", title: "New" } })
    );
  });

  it("deletes a draft by deleting its project item (no draft-delete mutation exists)", async () => {
    graphql.mockResolvedValueOnce({ deleteProjectV2Item: { deletedItemId: "PVTI_1" } });

    await repository.delete("project-1", "PVTI_1");

    const [query, variables] = graphql.mock.calls[0];
    expect(query).toContain("deleteProjectV2Item");
    expect(query).not.toContain("deleteProjectV2DraftIssue");
    expect(variables).toEqual(
      expect.objectContaining({ input: { projectId: "project-1", itemId: "PVTI_1" } })
    );
  });
});
