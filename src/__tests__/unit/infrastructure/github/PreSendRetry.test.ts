import { Octokit } from "@octokit/rest";
import { describe, expect, it, vi } from "vitest";
import { MCPErrorCode } from "../../../../domain/mcp-types";
import { GitHubErrorHandler } from "../../../../infrastructure/github/GitHubErrorHandler";
import { installPreSendRetry } from "../../../../infrastructure/github/PreSendRetry";

const tlsFailure = () =>
  Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(
      new Error("Client network socket disconnected before secure TLS connection was established"),
      { code: "ECONNRESET" }
    ),
  });

const ok = () =>
  new Response(JSON.stringify({ id: 1 }), {
    status: 201,
    headers: { "content-type": "application/json" },
  });

function client(fetch: (...args: unknown[]) => Promise<Response>) {
  const octokit = new Octokit({ request: { fetch } });
  installPreSendRetry(octokit, new GitHubErrorHandler(), [1, 1]);
  return octokit;
}

describe("installPreSendRetry", () => {
  it("replays a POST whose TLS handshake failed, then succeeds", async () => {
    const fetch = vi.fn().mockRejectedValueOnce(tlsFailure()).mockResolvedValueOnce(ok());
    const res = await client(fetch).request("POST /repos/o/r/git/blobs", { content: "x" });
    expect(res.status).toBe(201);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("a persistent pre-send failure is a typed network refusal, not a GitHub 500", async () => {
    const fetch = vi.fn().mockRejectedValue(tlsFailure());
    const error = await client(fetch)
      .request("POST /repos/o/r/git/blobs", { content: "x" })
      .catch((e) => e);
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
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ message: "boom" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      })
    );
    const error = await client(fetch)
      .request("POST /repos/o/r/git/blobs", { content: "x" })
      .catch((e) => e);
    expect(error.status).toBe(500);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
