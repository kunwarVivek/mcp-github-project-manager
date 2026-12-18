import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { RateLimitError } from "../../../../domain/errors";
import { MCPErrorCode } from "../../../../domain/mcp-types";
import { GitHubRequestExecutor } from "../../../../infrastructure/github/GitHubRequestExecutor";
import { RateLimitManager } from "../../../../infrastructure/github/RateLimitManager";
import type { OctokitInstance } from "../../../../infrastructure/github/types";
import { ToolValidator } from "../../../../infrastructure/tools/ToolValidator";
import { asOctokit } from "../../../helpers/mockTypes";

describe("GitHubRequestExecutor", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function octokitWith(graphql: Mock): OctokitInstance {
    return asOctokit({ graphql });
  }

  it("retries a retryable failure and then succeeds", async () => {
    const executor = new GitHubRequestExecutor(new RateLimitManager({ floor: 0 }));
    const operation = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("bad gateway"), { status: 502 }))
      .mockResolvedValueOnce("ok");

    const result = executor.run("rest", operation, "testing", { idempotent: true });
    await vi.runAllTimersAsync();

    await expect(result).resolves.toBe("ok");
    expect(operation).toHaveBeenCalledTimes(2);
  });

  it("does not retry a non-retryable failure", async () => {
    const executor = new GitHubRequestExecutor(new RateLimitManager({ floor: 0 }));
    const operation = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("not found"), { status: 404 }));

    await expect(
      executor.run("rest", operation, "testing", { idempotent: true })
    ).rejects.toThrow();
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("refuses to fire when the budget is exhausted beyond the maximum wait", async () => {
    const limiter = new RateLimitManager({ floor: 100, maxWaitMs: 1000 });
    limiter.record("graphql", { remaining: 0, resetAt: new Date(Date.now() + 120_000) });
    const graphql = vi.fn();
    const executor = new GitHubRequestExecutor(limiter);

    await expect(
      executor.graphql(octokitWith(graphql), "query", {}, "testing")
    ).rejects.toBeInstanceOf(RateLimitError);
    expect(graphql).not.toHaveBeenCalled();
  });

  it("folds a GraphQL rateLimit field into the budget", async () => {
    const limiter = new RateLimitManager({ floor: 100 });
    const resetAt = new Date(Date.now() + 60_000);
    const graphql = vi.fn().mockResolvedValue({
      rateLimit: { remaining: 4321, resetAt: resetAt.toISOString() },
    });
    const executor = new GitHubRequestExecutor(limiter);

    await executor.graphql(octokitWith(graphql), "query", {}, "testing");

    expect(limiter.getBudget("graphql")).toEqual({ remaining: 4321, resetAt });
  });

  it("learns the budget from response headers through the Octokit hook", async () => {
    const hooks: { after?: (response: { headers: Record<string, string> }) => void } = {};
    const octokit = {
      hook: {
        after: (_name: string, fn: typeof hooks.after) => {
          hooks.after = fn;
        },
        error: vi.fn(),
      },
    } as unknown as OctokitInstance;

    const executor = GitHubRequestExecutor.for(octokit);
    const reset = Math.floor(Date.now() / 1000) + 60;
    hooks.after?.({
      headers: {
        "x-ratelimit-resource": "core",
        "x-ratelimit-remaining": "17",
        "x-ratelimit-reset": String(reset),
      },
    });

    expect(executor.rateLimiter.getBudget("rest")?.remaining).toBe(17);
    expect(GitHubRequestExecutor.for(octokit)).toBe(executor);
  });

  describe("idempotency", () => {
    const badGateway = () => Object.assign(new Error("bad gateway"), { status: 502 });

    it("a non-idempotent write answered 502 ends GITHUB_OUTCOME_UNKNOWN, and ToolValidator.mapGitHubError keeps that code", async () => {
      const executor = new GitHubRequestExecutor(new RateLimitManager({ floor: 0 }));
      const error = await executor
        .run("rest", vi.fn().mockRejectedValue(badGateway()), "creating", { idempotent: false })
        .catch((e: unknown) => e);

      expect(error).toMatchObject({ mcpErrorCode: MCPErrorCode.GITHUB_OUTCOME_UNKNOWN });
      expect(ToolValidator.mapGitHubError(error, "t").code).toBe(
        MCPErrorCode.GITHUB_OUTCOME_UNKNOWN
      );
    });

    it("retries a read 502 that carries a far x-ratelimit-reset after a short backoff", async () => {
      const executor = new GitHubRequestExecutor(new RateLimitManager({ floor: 0 }));
      const withHeaders = Object.assign(new Error("bad gateway"), {
        status: 502,
        response: {
          headers: {
            "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3000),
            "x-ratelimit-remaining": "4000",
          },
        },
      });
      const operation = vi.fn().mockRejectedValueOnce(withHeaders).mockResolvedValueOnce("ok");

      const result = executor.run("rest", operation, "t", { idempotent: true });
      await vi.advanceTimersByTimeAsync(2500);

      await expect(result).resolves.toBe("ok");
      expect(operation).toHaveBeenCalledTimes(2);
    });

    it("retries a GraphQL query on 502", async () => {
      const executor = new GitHubRequestExecutor(new RateLimitManager({ floor: 0 }));
      const graphql = vi.fn().mockRejectedValueOnce(badGateway()).mockResolvedValueOnce({ ok: 1 });

      const result = executor.graphql(octokitWith(graphql), "query Q { viewer { id } }", {}, "t");
      await vi.runAllTimersAsync();

      await expect(result).resolves.toEqual({ ok: 1 });
      expect(graphql).toHaveBeenCalledTimes(2);
    });

    it("never replays a GraphQL mutation after a 502 (the write may have committed)", async () => {
      const executor = new GitHubRequestExecutor(new RateLimitManager({ floor: 0 }));
      const graphql = vi.fn().mockRejectedValue(badGateway());

      const result = executor.graphql(
        octokitWith(graphql),
        "# create\n  mutation($input: CreateIssueInput!) { createIssue(input: $input) { issue { id } } }",
        {},
        "t"
      );
      const assertion = expect(result).rejects.toThrow();
      await vi.runAllTimersAsync();

      await assertion;
      expect(graphql).toHaveBeenCalledTimes(1);
    });

    it("does not replay a non-idempotent REST write on 502 or ECONNRESET, but does a read", async () => {
      const executor = new GitHubRequestExecutor(new RateLimitManager({ floor: 0 }));
      const reset = Object.assign(new Error("reset"), { code: "ECONNRESET" });
      for (const failure of [badGateway(), reset]) {
        const write = vi.fn().mockRejectedValue(failure);
        const attempt = expect(
          executor.run("rest", write, "creating", { idempotent: false })
        ).rejects.toThrow();
        await vi.runAllTimersAsync();
        await attempt;
        expect(write).toHaveBeenCalledTimes(1);
      }
      const read = vi.fn().mockRejectedValueOnce(badGateway()).mockResolvedValueOnce("ok");
      const result = executor.run("rest", read, "reading", { idempotent: true });
      await vi.runAllTimersAsync();
      await expect(result).resolves.toBe("ok");
      expect(read).toHaveBeenCalledTimes(2);
    });

    it("replays a GraphQL mutation GitHub refused as a temporary project conflict", async () => {
      const executor = new GitHubRequestExecutor(new RateLimitManager({ floor: 0 }));
      const conflict = Object.assign(
        new Error(
          "Request failed due to following response errors:\n - Your attempt to move this item created a temporary conflict. Please try again."
        ),
        { errors: [{ type: "VALIDATION" }], response: { data: null } }
      );
      const graphql = vi
        .fn()
        .mockRejectedValueOnce(conflict)
        .mockResolvedValueOnce({ addProjectV2ItemById: { item: { id: "PVTI_1" } } });

      const result = executor.graphql(
        octokitWith(graphql),
        "mutation($input: AddProjectV2ItemByIdInput!) { addProjectV2ItemById(input: $input) { item { id } } }",
        {},
        "adding"
      );
      await vi.runAllTimersAsync();

      await expect(result).resolves.toEqual({ addProjectV2ItemById: { item: { id: "PVTI_1" } } });
      expect(graphql).toHaveBeenCalledTimes(2);
    });

    it("never replays a mutation GitHub refused for another validation reason", async () => {
      const executor = new GitHubRequestExecutor(new RateLimitManager({ floor: 0 }));
      const graphql = vi.fn().mockRejectedValue(
        Object.assign(new Error("Request failed: - Field value is invalid"), {
          response: { data: null },
        })
      );

      const result = executor.graphql(octokitWith(graphql), "mutation { x }", {}, "t");
      const assertion = expect(result).rejects.toThrow();
      await vi.runAllTimersAsync();

      await assertion;
      expect(graphql).toHaveBeenCalledTimes(1);
    });

    const internal = () =>
      Object.assign(
        new Error(
          "Request failed due to following response errors:\n - Something went wrong while executing your query on 2026-12-17T15:45:12Z. Please include `2363:1CBFCA:2046DA6:31877A8:6B240387` when reporting this issue."
        ),
        {
          errors: [{ message: "Something went wrong while executing your query" }],
          response: { data: null },
        }
      );

    it("replays a query GitHub failed on its side", async () => {
      const executor = new GitHubRequestExecutor(new RateLimitManager({ floor: 0 }));
      const graphql = vi
        .fn()
        .mockRejectedValueOnce(internal())
        .mockResolvedValueOnce({ repository: { id: "R_1" } });

      const result = executor.graphql(
        octokitWith(graphql),
        "query { repository { id } }",
        {},
        "reading"
      );
      await vi.runAllTimersAsync();

      await expect(result).resolves.toEqual({ repository: { id: "R_1" } });
      expect(graphql).toHaveBeenCalledTimes(2);
    });

    it("never replays a mutation GitHub failed on its side: it may have been applied", async () => {
      const executor = new GitHubRequestExecutor(new RateLimitManager({ floor: 0 }));
      const graphql = vi.fn().mockRejectedValue(internal());

      const result = executor.graphql(
        octokitWith(graphql),
        "mutation($input: CreateIssueInput!) { createIssue(input: $input) { issue { id } } }",
        {},
        "creating"
      );
      const assertion = expect(result).rejects.toMatchObject({
        code: "GITHUB_OUTCOME_UNKNOWN",
        details: { outcomeUnknown: true, githubRequestId: "2363:1CBFCA:2046DA6:31877A8:6B240387" },
      });
      await vi.runAllTimersAsync();

      await assertion;
      expect(graphql).toHaveBeenCalledTimes(1);
    });

    it("reports a query GitHub keeps failing on its side as a transient server error", async () => {
      const executor = new GitHubRequestExecutor(new RateLimitManager({ floor: 0 }));
      const graphql = vi.fn().mockRejectedValue(internal());

      const result = executor.graphql(
        octokitWith(graphql),
        "query { viewer { id } }",
        {},
        "reading"
      );
      const assertion = expect(result).rejects.toMatchObject({ code: "GITHUB_SERVER_ERROR" });
      await vi.runAllTimersAsync();

      await assertion;
      expect(graphql.mock.calls.length).toBeGreaterThan(1);
    });

    it("replays a mutation whose HTTP/2 stream GitHub refused before processing it", async () => {
      const executor = new GitHubRequestExecutor(new RateLimitManager({ floor: 0 }));
      const refused = Object.assign(
        new Error("Stream closed with error code NGHTTP2_REFUSED_STREAM"),
        {
          status: 500,
          response: { status: 500, headers: {} },
          cause: Object.assign(new Error("Stream closed with error code NGHTTP2_REFUSED_STREAM"), {
            code: "ERR_HTTP2_STREAM_ERROR",
          }),
        }
      );
      const graphql = vi
        .fn()
        .mockRejectedValueOnce(refused)
        .mockResolvedValueOnce({ deleteProjectV2Item: { deletedItemId: "PVTI_1" } });

      const result = executor.graphql(
        octokitWith(graphql),
        "mutation($input: DeleteProjectV2ItemInput!) { deleteProjectV2Item(input: $input) { deletedItemId } }",
        {},
        "deleting"
      );
      await vi.runAllTimersAsync();

      await expect(result).resolves.toEqual({ deleteProjectV2Item: { deletedItemId: "PVTI_1" } });
      expect(graphql).toHaveBeenCalledTimes(2);
    });

    it("replays a write that provably never left the machine (DNS failure)", async () => {
      const executor = new GitHubRequestExecutor(new RateLimitManager({ floor: 0 }));
      const write = vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error("dns"), { code: "ENOTFOUND" }))
        .mockResolvedValueOnce("created");

      const result = executor.run("rest", write, "creating", { idempotent: false });
      await vi.runAllTimersAsync();

      await expect(result).resolves.toBe("created");
      expect(write).toHaveBeenCalledTimes(2);
    });
  });

  describe("rate-limit retries", () => {
    const limited = (retryAfter: string) =>
      Object.assign(new Error("You have exceeded a secondary rate limit"), {
        status: 403,
        response: {
          headers: {
            "retry-after": retryAfter,
            "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3000),
          },
        },
      });

    it("waits retry-after, not the far-away reset, and then retries", async () => {
      const executor = new GitHubRequestExecutor(new RateLimitManager({ floor: 0 }));
      const operation = vi.fn().mockRejectedValueOnce(limited("2")).mockResolvedValueOnce("ok");

      const result = executor.run("rest", operation, "t", { idempotent: false });
      await vi.advanceTimersByTimeAsync(3000);

      await expect(result).resolves.toBe("ok");
      expect(operation).toHaveBeenCalledTimes(2);
    });

    it("reports a rate-limit window longer than a retry is worth instead of retrying", async () => {
      const executor = new GitHubRequestExecutor(new RateLimitManager({ floor: 0 }));
      const operation = vi.fn().mockRejectedValue(limited("120"));

      const error = await executor
        .run("rest", operation, "t", { idempotent: true })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(RateLimitError);
      expect(operation).toHaveBeenCalledTimes(1);
    });
  });
});
