import { describe, expect, it } from "vitest";
import { GitHubApiError, RateLimitError } from "../../../../domain/errors";
import { MCPErrorCode } from "../../../../domain/mcp-types";
import {
  isAmbiguousWriteFailure,
  isContentsWriteConflict,
  isRefUpdateConflict,
} from "../../../../infrastructure/agent/WriteConflict";
import { REQUEST_TIMEOUT_CODE } from "../../../../infrastructure/github/RequestResilience";

const answer = (status: number, message: string) => Object.assign(new Error(message), { status });

describe("isRefUpdateConflict (git ref update, no force)", () => {
  it.each([
    [409, "Conflict"],
    [422, "Update is not a fast forward"],
    [422, "Update is not a fast-forward"],
    [422, "Reference cannot be updated"],
  ])("%i %s is a lost compare-and-swap", (status, message) => {
    expect(isRefUpdateConflict(answer(status, message))).toBe(true);
  });

  it.each([
    [422, "Object does not exist"],
    [422, "Validation Failed"],
    [403, "Resource not accessible by integration"],
    [500, "Server Error"],
    [409, "Repository rule violations found"],
    [422, "Reference cannot be updated: protected branch hook declined"],
    [422, "Required status check is expected (GH006)"],
  ])("%i %s is not retried", (status, message) => {
    expect(isRefUpdateConflict(answer(status, message))).toBe(false);
  });

  const SHA_A = "94c43b2467f27d69fe997b8a50bedd056c26230d";
  const SHA_B = "36baa43b42cdd7e7153e3c2ef6534dedc4b708af";

  it("GraphQL createCommitOnBranch losing the head race is a lost compare-and-swap, in both wordings", () => {
    expect(
      isRefUpdateConflict(
        new Error(
          'GitHub GraphQL error [STALE_DATA] at createCommitOnBranch: Expected branch to point to "x" but it did not.'
        )
      )
    ).toBe(true);
    expect(
      isRefUpdateConflict(
        new Error(
          `Permission denied while executing GraphQL operation: is at ${SHA_A} but expected ${SHA_B}`
        )
      )
    ).toBe(true);
  });

  it("a genuine permission error or a rule rejection of that mutation is not a lost race", () => {
    expect(
      isRefUpdateConflict(
        new Error("Permission denied while executing GraphQL operation: Resource not accessible")
      )
    ).toBe(false);
    expect(
      isRefUpdateConflict(
        new Error(
          `Permission denied while executing GraphQL operation: Repository rule violations found; branch is at ${SHA_A} but expected ${SHA_B}`
        )
      )
    ).toBe(false);
  });

  it("an error without a status is not a conflict", () => {
    expect(isRefUpdateConflict(new Error("Reference cannot be updated"))).toBe(false);
    expect(isRefUpdateConflict("boom")).toBe(false);
  });
});

describe("isContentsWriteConflict (Contents API PUT)", () => {
  it("409 with a stale sha is a lost race", () => {
    expect(
      isContentsWriteConflict(answer(409, "registry.json does not match abc"), {
        presentedSha: true,
      })
    ).toBe(true);
  });

  it("the Contents API can lose to the ref race too", () => {
    expect(
      isContentsWriteConflict(answer(422, "Reference cannot be updated"), { presentedSha: true })
    ).toBe(true);
  });

  it("creating a file a rival created first (sha wasn't supplied) is a lost race", () => {
    const error = answer(422, 'Invalid request.\n\n"sha" wasn\'t supplied.');
    expect(isContentsWriteConflict(error, { presentedSha: false })).toBe(true);
  });

  it("a missing sha on an update is a malformed request, not a race", () => {
    const error = answer(422, 'Invalid request.\n\n"sha" wasn\'t supplied.');
    expect(isContentsWriteConflict(error, { presentedSha: true })).toBe(false);
  });

  it.each([
    [409, "Repository rule violations found"],
    [409, "Changes must be made through a pull request. protected branch"],
    [422, "Reference cannot be updated by a ruleset"],
    [403, "Resource not accessible"],
    [404, "Not Found"],
  ])("%i %s is never retried", (status, message) => {
    expect(isContentsWriteConflict(answer(status, message), { presentedSha: false })).toBe(false);
  });
});

describe("isAmbiguousWriteFailure (a write that may have applied)", () => {
  it.each([500, 502, 503, 504])("a raw HTTP %i could have been committed first", (status) => {
    expect(isAmbiguousWriteFailure(answer(status, "Server Error"))).toBe(true);
  });

  it.each([
    [400, "Bad Request"],
    [401, "Bad credentials"],
    [403, "Resource not accessible by integration"],
    [404, "Not Found"],
    [409, "registry.json does not match 3f2a"],
    [422, "Reference cannot be updated"],
    [429, "You have exceeded a secondary rate limit"],
  ])("a %i answer says the write did not happen", (status, message) => {
    expect(isAmbiguousWriteFailure(answer(status, message))).toBe(false);
  });

  it("answers typed by the request executor: a 5xx, a GraphQL failure on GitHub's side", () => {
    const serverError = new GitHubApiError(
      "Bad Gateway",
      502,
      "API_ERROR",
      MCPErrorCode.GITHUB_SERVER_ERROR
    );
    const unknown = new GitHubApiError(
      "Something went wrong while executing your query",
      undefined,
      "GITHUB_OUTCOME_UNKNOWN",
      MCPErrorCode.GITHUB_OUTCOME_UNKNOWN,
      { outcomeUnknown: true, githubRequestId: "ABCD:1234" }
    );
    expect(isAmbiguousWriteFailure(serverError)).toBe(true);
    expect(isAmbiguousWriteFailure(unknown)).toBe(true);
  });

  it("a typed 5xx that never left this machine is not ambiguous, and neither is a rate limit", () => {
    const unreachable = new GitHubApiError(
      "GitHub is unreachable (ENOTFOUND)",
      500,
      "GITHUB_UNREACHABLE",
      MCPErrorCode.GITHUB_UNREACHABLE
    );
    expect(isAmbiguousWriteFailure(unreachable)).toBe(false);
    expect(isAmbiguousWriteFailure(new RateLimitError())).toBe(false);
  });

  it("a connection that broke, or hit the request deadline, after the request may have left is", () => {
    const reset = Object.assign(new Error("fetch failed"), {
      status: 500,
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    const deadline = Object.assign(new Error("GitHub did not answer within 20000ms"), {
      code: REQUEST_TIMEOUT_CODE,
    });
    expect(isAmbiguousWriteFailure(reset)).toBe(true);
    expect(isAmbiguousWriteFailure(deadline)).toBe(true);
  });

  it("a failure that provably happened before the request left is not: it cannot have applied", () => {
    const dns = Object.assign(new Error("fetch failed"), {
      status: 500,
      cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), {
        code: "ENOTFOUND",
      }),
    });
    expect(isAmbiguousWriteFailure(dns)).toBe(false);
  });

  it("an error with no status and no network cause (a bug, a refusal raised locally) is not", () => {
    expect(isAmbiguousWriteFailure(new Error("boom"))).toBe(false);
    expect(isAmbiguousWriteFailure(undefined)).toBe(false);
    expect(isAmbiguousWriteFailure("500")).toBe(false);
  });
});
