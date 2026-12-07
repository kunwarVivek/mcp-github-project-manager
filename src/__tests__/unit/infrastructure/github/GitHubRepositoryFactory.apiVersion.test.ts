import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GITHUB_REST_API_VERSION,
  GitHubRepositoryFactory,
} from "../../../../infrastructure/github/GitHubRepositoryFactory";
import { tokenAuth } from "../../../helpers/githubAuth";

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("GitHubRepositoryFactory request headers", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => json({ login: "octocat", data: {} }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function sentHeaders(): Headers {
    const [, init] = fetchMock.mock.calls[0];
    return new Headers(init?.headers);
  }

  it("pins REST calls to the dated API version", async () => {
    const factory = GitHubRepositoryFactory.fromAuth(tokenAuth(), "o", "r");

    await factory.getOctokit().rest.users.getAuthenticated();

    expect(GITHUB_REST_API_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(sentHeaders().get("x-github-api-version")).toBe(GITHUB_REST_API_VERSION);
  });

  it("sends no dead preview media types or GraphQL feature flags", async () => {
    const factory = GitHubRepositoryFactory.fromAuth(tokenAuth(), "o", "r");

    await factory.getOctokit().rest.users.getAuthenticated();
    await factory.graphql("query { viewer { login } }");

    for (const [, init] of fetchMock.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get("accept") ?? "").not.toMatch(/preview/i);
      expect(headers.get("graphql-features")).toBeNull();
    }
  });
});
