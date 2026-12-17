import { Octokit } from "@octokit/rest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCPErrorCode } from "../../../../domain/mcp-types";
import { GitHubErrorHandler } from "../../../../infrastructure/github/GitHubErrorHandler";
import { GitHubRequestExecutor } from "../../../../infrastructure/github/GitHubRequestExecutor";
import {
  installRequestResilience,
  parseRequestTimeoutMs,
} from "../../../../infrastructure/github/RequestResilience";

const tlsFailure = () =>
  Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(
      new Error("Client network socket disconnected before secure TLS connection was established"),
      { code: "ECONNRESET" }
    ),
  });

type Refusal = { mcpErrorCode?: unknown; message: string; status?: number };
const refusal = (e: unknown) => e as Refusal;
/** The refusal a call ends with; fails loudly when it succeeds. */
async function refused(call: Promise<unknown>): Promise<Refusal> {
  return call.then(
    () => {
      throw new Error("expected a refusal");
    },
    (e: unknown) => e as Refusal
  );
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** A fetch that never answers; it rejects only when its request is aborted. */
const hang = (_url: unknown, init?: { signal?: AbortSignal }) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () =>
      reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }))
    );
  });

function client(fetch: (...args: never[]) => Promise<Response>, timeoutMs = 1000) {
  const octokit = new Octokit({ request: { fetch } });
  installRequestResilience(octokit, new GitHubErrorHandler(), { timeoutMs, backoffMs: [1, 1] });
  return octokit;
}

describe("pre-send replay", () => {
  it("replays a POST whose TLS handshake failed, then succeeds", async () => {
    const fetch = vi.fn().mockRejectedValueOnce(tlsFailure()).mockResolvedValueOnce(json(201, {}));
    const res = await client(fetch).request("POST /repos/o/r/git/blobs", { content: "x" });
    expect(res.status).toBe(201);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("a persistent pre-send failure is a typed network refusal, not a GitHub 500", async () => {
    const fetch = vi.fn().mockRejectedValue(tlsFailure());
    const error = await refused(
      client(fetch).request("POST /repos/o/r/git/blobs", { content: "x" })
    );
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(error.mcpErrorCode).toBe(MCPErrorCode.GITHUB_UNREACHABLE);
    expect(error.message).not.toMatch(/server error|500/);
  });

  it("does not replay a POST that failed after the request may have been sent", async () => {
    const reset = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    const fetch = vi.fn().mockRejectedValue(reset);
    await client(fetch)
      .request("POST /repos/o/r/git/blobs", { content: "x" })
      .catch(() => undefined);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not replay a POST answered with a 500", async () => {
    const fetch = vi.fn().mockResolvedValue(json(500, { message: "boom" }));
    const error = await refused(
      client(fetch).request("POST /repos/o/r/git/blobs", { content: "x" })
    );
    expect(error.status).toBe(500);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("stops replaying once the request deadline would be exceeded", async () => {
    const fetch = vi.fn().mockRejectedValue(tlsFailure());
    const octokit = new Octokit({ request: { fetch } });
    installRequestResilience(octokit, new GitHubErrorHandler(), {
      timeoutMs: 50,
      backoffMs: [10, 1000],
    });
    const error = await refused(octokit.request("GET /user"));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(error.mcpErrorCode).toBe(MCPErrorCode.GITHUB_UNREACHABLE);
  });
});

/** Octokit registers its timers a few microtask turns in; step the clock until all have fired. */
async function settle() {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(500);
}

describe("request deadline", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("a GET that hangs is replayed once by the executor, then refused GITHUB_UNREACHABLE", async () => {
    const fetch = vi.fn(hang);
    const octokit = client(fetch);
    const outcome = GitHubRequestExecutor.for(octokit)
      .run("rest", () => octokit.request("GET /user"), "reading the user", { idempotent: true })
      .catch(refusal);
    await settle();
    const error = (await outcome) as Refusal;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(error.mcpErrorCode).toBe(MCPErrorCode.GITHUB_UNREACHABLE);
    expect(error.message).not.toMatch(/server error|\b500\b/);
  });

  it("a GET that hangs once succeeds on the replay", async () => {
    const fetch = vi
      .fn()
      .mockImplementationOnce(hang)
      .mockResolvedValueOnce(json(200, { login: "a" }));
    const octokit = client(fetch);
    const outcome = GitHubRequestExecutor.for(octokit).run(
      "rest",
      () => octokit.request("GET /user"),
      "reading the user",
      { idempotent: true }
    );
    await settle();
    expect((await outcome).data).toEqual({ login: "a" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("a POST that hangs is attempted once and ends GITHUB_OUTCOME_UNKNOWN", async () => {
    const fetch = vi.fn(hang);
    const octokit = client(fetch);
    const outcome = GitHubRequestExecutor.for(octokit)
      .run("rest", () => octokit.request("POST /repos/o/r/issues", { title: "t" }), "creating", {
        idempotent: false,
      })
      .catch(refusal);
    await settle();
    const error = (await outcome) as Refusal;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(error.mcpErrorCode).toBe(MCPErrorCode.GITHUB_OUTCOME_UNKNOWN);
    expect(error.message).not.toMatch(/server error/i);
  });

  it("a GraphQL query that hangs times out and is a network refusal", async () => {
    const fetch = vi.fn(hang);
    const octokit = client(fetch);
    const outcome = GitHubRequestExecutor.for(octokit)
      .graphql<unknown>(octokit, "query { viewer { login } }", {}, "reading the viewer")
      .catch(refusal);
    await settle();
    const error = (await outcome) as Refusal;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(error.mcpErrorCode).toBe(MCPErrorCode.GITHUB_UNREACHABLE);
  });

  it("a GraphQL mutation that hangs is attempted once", async () => {
    const fetch = vi.fn(hang);
    const octokit = client(fetch);
    const outcome = GitHubRequestExecutor.for(octokit)
      .graphql<unknown>(octokit, "mutation { x }", {}, "mutating")
      .catch(refusal);
    await settle();
    expect(((await outcome) as Refusal).mcpErrorCode).toBe(MCPErrorCode.GITHUB_OUTCOME_UNKNOWN);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("a timed-out request's signal never leaks into the next request", async () => {
    const fetch = vi.fn().mockImplementationOnce(hang).mockResolvedValueOnce(json(200, {}));
    const octokit = client(fetch);
    const first = octokit.request("GET /user").catch((e: unknown) => e);
    await settle();
    await first;
    const second = await octokit.request("GET /user");
    expect(second.status).toBe(200);
    expect(fetch.mock.calls[1]?.[1]?.signal.aborted).toBe(false);
  });

  it("timeoutMs 0 sets no deadline", async () => {
    const fetch = vi.fn().mockResolvedValue(json(200, {}));
    await client(fetch, 0).request("GET /user");
    expect(fetch.mock.calls[0]?.[1]?.signal).toBeUndefined();
  });
});

describe("parseRequestTimeoutMs", () => {
  it("defaults when unset or invalid, accepts 0 and positive integers", () => {
    expect(parseRequestTimeoutMs(undefined)).toBe(20_000);
    expect(parseRequestTimeoutMs("abc")).toBe(20_000);
    expect(parseRequestTimeoutMs("-5")).toBe(20_000);
    expect(parseRequestTimeoutMs("0")).toBe(0);
    expect(parseRequestTimeoutMs("1500")).toBe(1500);
  });
});
