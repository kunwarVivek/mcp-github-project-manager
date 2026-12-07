import { describe, expect, it } from "vitest";
import type { GitHubRepositoryFactory } from "../../../infrastructure/github/GitHubRepositoryFactory";
import { checkPrLinksIssue } from "../../../services/agent/PrLinkage";

function factoryWith(graphql: () => Promise<unknown>): GitHubRepositoryFactory {
  return {
    getConfig: () => ({ owner: "o", repo: "r" }),
    graphql,
  } as unknown as GitHubRepositoryFactory;
}

describe("checkPrLinksIssue", () => {
  it("answers PR_NOT_FOUND when GitHub raises its NOT_FOUND GraphQL error for a missing PR", async () => {
    const factory = factoryWith(async () => {
      throw new Error(
        "GitHub API Error - Resource not found while executing GraphQL operation: Could not resolve to a PullRequest with the number of 999999999."
      );
    });

    await expect(checkPrLinksIssue(factory, 42, 999999999)).resolves.toMatchObject({
      ok: false,
      code: "PR_NOT_FOUND",
    });
  });

  it("does not hide other GitHub failures as a missing PR", async () => {
    const factory = factoryWith(async () => {
      throw new Error("rate limited");
    });

    await expect(checkPrLinksIssue(factory, 42, 7)).rejects.toThrow("rate limited");
  });
});
