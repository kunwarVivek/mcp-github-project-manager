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

  const prWith = (body: string, refs: unknown[] = [], state = "OPEN") =>
    factoryWith(async () => ({
      repository: {
        pullRequest: {
          number: 7,
          url: "https://github.com/o/r/pull/7",
          state,
          body,
          closingIssuesReferences: { nodes: refs },
        },
      },
    }));

  it("a closing reference to another repository's issue does not link", async () => {
    await expect(checkPrLinksIssue(prWith("Closes other/repo#42"), 42, 7)).resolves.toMatchObject({
      ok: false,
      code: "PR_NOT_LINKED",
    });
    await expect(
      checkPrLinksIssue(
        prWith("", [{ number: 42, repository: { nameWithOwner: "other/repo" } }]),
        42,
        7
      )
    ).resolves.toMatchObject({ ok: false, code: "PR_NOT_LINKED" });
  });

  it("a closing reference to this repository's issue links, qualified or not", async () => {
    await expect(checkPrLinksIssue(prWith("Closes O/R#42"), 42, 7)).resolves.toMatchObject({
      ok: true,
    });
    await expect(checkPrLinksIssue(prWith("Fixes #42"), 42, 7)).resolves.toMatchObject({
      ok: true,
    });
    await expect(
      checkPrLinksIssue(prWith("", [{ number: 42, repository: { nameWithOwner: "o/r" } }]), 42, 7)
    ).resolves.toMatchObject({ ok: true });
  });

  it("a PR closed without merging is refused PR_CLOSED", async () => {
    await expect(
      checkPrLinksIssue(prWith("Closes #42", [], "CLOSED"), 42, 7)
    ).resolves.toMatchObject({ ok: false, code: "PR_CLOSED" });
  });
});
