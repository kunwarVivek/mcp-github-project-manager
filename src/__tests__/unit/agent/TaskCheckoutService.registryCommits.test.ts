import { describe, expect, it, vi } from "vitest";
import type { Agent } from "../../../domain/agent-orchestration-types";
import { AgentStore } from "../../../infrastructure/agent/AgentStore";
import { clearItemHeartbeatTargets } from "../../../infrastructure/agent/ItemHeartbeatStore";
import type { AgentFieldProvisioner } from "../../../services/agent/AgentFieldProvisioner";
import { TaskCheckoutService } from "../../../services/agent/TaskCheckoutService";
import { BoardFake } from "../../helpers/BoardFake";
import { FakeGitHub } from "../../helpers/FakeGitHub";

const PROJECT = "P1";

function worker(id: string): Agent {
  return {
    id,
    name: `agent-${id}`,
    role: "engineer",
    runtime: "claude-code",
    capabilities: ["typescript"],
    status: "idle",
    registeredAt: "2026-01-01T00:00:00Z",
    lastHeartbeat: new Date().toISOString(),
  };
}

/** The claims file of a repository that has seen a claim; the first claim of a bare one creates it. */
const CLAIMS_FILE = { "claims.json": JSON.stringify({ version: 1, claims: {} }) };

function world(maxWriteAttempts?: number) {
  clearItemHeartbeatTargets();
  const github = new FakeGitHub();
  github.seedRegistry([worker("a")], CLAIMS_FILE);
  const board = new BoardFake();
  for (const n of [1, 2]) {
    board.addIssue({ number: n, items: [{ id: `item-${n}`, projectId: PROJECT }] });
  }
  const factory = board.factory(github);
  const store = new AgentStore(factory, { sleep: async () => {}, maxWriteAttempts });
  const service = new TaskCheckoutService(factory, store, undefined, undefined, undefined, {
    ensure: vi.fn(async () => undefined),
  } as unknown as AgentFieldProvisioner);
  const git = github.rest.git;
  const gitCalls: string[] = [];
  // The tree, commit and ref update of a registry commit happen inside the one GraphQL request
  // (the fake runs them behind it), so only the calls a client makes itself are counted here.
  for (const name of ["getRef", "getCommit", "createBlob"] as const) {
    const real = git[name] as (...a: unknown[]) => Promise<unknown>;
    git[name] = vi.fn((...a: unknown[]) => {
      gitCalls.push(name);
      return real(...a);
    }) as never;
  }
  const requests = () =>
    board.graphql.mock.calls.length +
    github.contentReads +
    github.contentWrites.length +
    github.commentPageRequests.length +
    gitCalls.length;
  const commitRequests = () =>
    board.graphql.mock.calls.filter(([query]) => FakeGitHub.isCommitOnBranch(query)).length;
  const headReads = () =>
    board.graphql.mock.calls.filter(([query]) => FakeGitHub.isHeadRead(query)).length;
  return { github, board, service, gitCalls, requests, commitRequests, headReads };
}

const EXPECTED_CLAIM_REQUESTS = 11;
const EXPECTED_RELEASE_REQUESTS = 5;

describe("registry commits of the worker loop", () => {
  it("claims and releases with one commit request each, and the head read only once", async () => {
    const w = world();
    const t0 = w.requests();

    const claimed = await w.service.checkoutTask("a", { projectId: PROJECT });
    const t1 = w.requests();
    const released = await w.service.releaseTask("a", "1", "switching");
    const t2 = w.requests();

    expect(claimed.success && released.success).toBe(true);
    // Each registry commit is ONE request (tree, commit and ref update server-side). The head and
    // both registry files are read in ONE request for the first one only (the ref is never read on
    // its own); the release starts from the head the checkout wrote.
    expect(w.commitRequests()).toBe(2);
    expect(w.headReads()).toBe(1);
    expect(w.gitCalls).toEqual([]);
    // Was 16 / 13 (a blob per file, tree, commit, ref update, the head re-read every time); the
    // release also reads neither registry file again: it holds what the checkout committed.
    expect(t1 - t0).toBeLessThanOrEqual(EXPECTED_CLAIM_REQUESTS);
    expect(t2 - t1).toBeLessThanOrEqual(EXPECTED_RELEASE_REQUESTS);
  });

  it("the claim pool is read beside the registry, not after it", async () => {
    const w = world();
    // The registry reads never answer: the pool query must be on its way regardless.
    const real = w.github.rest.repos.getContent;
    w.github.rest.repos.getContent = vi.fn(() => new Promise(() => {})) as never;
    const poolQueries = () =>
      w.board.graphql.mock.calls.filter(([query]) => /items\(first/.test(query)).length;

    void w.service.checkoutTask("a", { projectId: PROJECT });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(poolQueries()).toBe(1);
    w.github.rest.repos.getContent = real;
  });

  it("a checkout whose every registry write loses to 'Reference cannot be updated' is a typed CLAIM_CONFLICT", async () => {
    const w = world(2);
    w.github.rejectRefUpdates({ status: 422, message: "Reference cannot be updated" });

    const result = await w.service.checkoutTask("a", { projectId: PROJECT });

    expect(result).toMatchObject({ success: false, code: "CLAIM_CONFLICT" });
    expect(w.board.batches).toHaveLength(0);
  });

  it("a checkout that loses once to 'Reference cannot be updated' still claims the task", async () => {
    const w = world();
    const real = w.github.rest.git.updateRef;
    let lost = false;
    w.github.rest.git.updateRef = vi.fn(async (...a: Parameters<typeof real>) => {
      if (!lost) {
        lost = true;
        throw Object.assign(new Error("Reference cannot be updated"), { status: 422 });
      }
      return real(...a);
    }) as never;

    const result = await w.service.checkoutTask("a", { projectId: PROJECT });

    expect(result).toMatchObject({ success: true, issueNumber: 1 });
  });

  it("an unknown agent is told it is unknown before any project is asked for", async () => {
    const w = world();

    const result = await w.service.checkoutTask("nobody", {});

    expect(result).toMatchObject({ success: false, code: "AGENT_NOT_FOUND" });
  });

  it("a known agent that names no project, on a server with no default, is refused PROJECT_REQUIRED", async () => {
    const w = world();

    await expect(w.service.checkoutTask("a", {})).rejects.toMatchObject({
      cause: expect.objectContaining({ code: "PROJECT_REQUIRED" }),
    });
  });
});
