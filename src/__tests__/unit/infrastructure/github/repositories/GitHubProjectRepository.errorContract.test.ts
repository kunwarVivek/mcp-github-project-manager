import { describe, expect, it, vi } from "vitest";
import { GitHubApiError, ResourceNotFoundError } from "../../../../../domain/errors";
import { MCPErrorCode } from "../../../../../domain/mcp-types";
import { GitHubConfig } from "../../../../../infrastructure/github/GitHubConfig";
import { GitHubErrorHandler } from "../../../../../infrastructure/github/GitHubErrorHandler";
import { GitHubProjectRepository } from "../../../../../infrastructure/github/repositories/GitHubProjectRepository";
import { asOctokit } from "../../../../helpers/mockTypes";

/** Mimics Octokit's GraphqlResponseError: no HTTP status, an `errors` array. */
class FakeGraphqlResponseError extends Error {
  readonly response: unknown = { data: null };
  constructor(readonly errors: Array<Record<string, unknown>>) {
    super(errors.map((e) => e.message).join("; "));
  }
}

describe("typed GitHub errors reach the caller with their code", () => {
  it("a repository method keeps INSUFFICIENT_SCOPES and its required scopes", async () => {
    const graphql = vi.fn().mockRejectedValue(
      new FakeGraphqlResponseError([
        {
          type: "INSUFFICIENT_SCOPES",
          message:
            "The field requires one of the following scopes: ['project'], but your token has only been granted the: ['repo'] scopes.",
        },
      ])
    );
    const repository = new GitHubProjectRepository(
      asOctokit({ graphql }),
      new GitHubConfig("o", "r")
    );

    const error = await repository.deleteField("PVT_1", "PVTF_1").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GitHubApiError);
    const typed = error as GitHubApiError;
    expect(typed.code).toBe("INSUFFICIENT_SCOPES");
    expect(typed.mcpErrorCode).toBe(MCPErrorCode.UNAUTHORIZED);
    expect(typed.details?.requiredScopes).toEqual(["project"]);
    expect(typed.message).not.toContain("undefined");
  });

  it("a repository method keeps NOT_FOUND from GraphQL", async () => {
    const graphql = vi
      .fn()
      .mockRejectedValue(
        new FakeGraphqlResponseError([{ type: "NOT_FOUND", message: "Could not resolve" }])
      );
    const repository = new GitHubProjectRepository(
      asOctokit({ graphql }),
      new GitHubConfig("o", "r")
    );

    const error = await repository.listFields("PVT_1").catch((e: unknown) => e);

    expect((error as GitHubApiError).code).toBe("NOT_FOUND");
  });

  it("handleError returns an already-typed error unchanged", () => {
    const handler = new GitHubErrorHandler();
    const typed = new GitHubApiError("denied", undefined, "FORBIDDEN", MCPErrorCode.UNAUTHORIZED);
    const notFound = new ResourceNotFoundError("project" as never, "1");

    expect(handler.handleError(typed, "again")).toBe(typed);
    expect(handler.handleError(notFound, "again")).toBe(notFound);
  });
});
