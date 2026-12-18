import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../../../domain/agent-orchestration-types";
import { GitHubApiError } from "../../../domain/errors";
import { MCPErrorCode } from "../../../domain/mcp-types";
import { defaultOpsPolicyDocument } from "../../../domain/policy";
import { AgentStore } from "../../../infrastructure/agent/AgentStore";
import type { IssueClaim } from "../../../infrastructure/agent/IssueClaimStore";
import { clearItemHeartbeatTargets } from "../../../infrastructure/agent/ItemHeartbeatStore";
import { MAX_AMBIGUOUS_REPLAYS } from "../../../infrastructure/agent/WriteReplay";
import { AgentBudgetService } from "../../../services/agent/AgentBudgetService";
import type { AgentFieldProvisioner } from "../../../services/agent/AgentFieldProvisioner";
import { AgentRegistrationService } from "../../../services/agent/AgentRegistrationService";
import { TaskCheckoutService } from "../../../services/agent/TaskCheckoutService";
import { UnpaidDebitLedger } from "../../../services/agent/UnpaidDebitLedger";
import { BoardFake } from "../../helpers/BoardFake";
import { FakeGitHub } from "../../helpers/FakeGitHub";

/**
 * GitHub answers a registry write with a 5xx and the write may or may not have been applied. The
 * stores replay such a write like a lost race (bounded, backed off): a write that did land is
 * found on the re-read and not written twice, one that did not is written again, and one that
 * keeps failing surfaces GitHub's own error. Each mutator must be safe to run on a state that
 * already holds its own write.
 */

const BRANCH = "agent-registry";
const PROJECT = "P1";
const SERVER_ERROR = { status: 500, message: "Internal Server Error" };

/** A GraphQL mutation GitHub failed on its side, as the request executor types it. */
const outcomeUnknown = () =>
  new GitHubApiError(
    "Something went wrong while executing your query",
    undefined,
    "GITHUB_OUTCOME_UNKNOWN",
    MCPErrorCode.GITHUB_OUTCOME_UNKNOWN,
    { outcomeUnknown: true, githubRequestId: "A1B2:C3D4" }
  );
const badGateway = () =>
  new GitHubApiError("Bad Gateway", 502, "API_ERROR", MCPErrorCode.GITHUB_SERVER_ERROR);

function makeAgent(id: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    name: `agent-${id}`,
    role: "engineer",
    runtime: "claude-code",
    capabilities: ["typescript"],
    status: "idle",
    registeredAt: "2026-01-01T00:00:00Z",
    lastHeartbeat: new Date().toISOString(),
    ...overrides,
  };
}

const budgetOf = (metered = 0) => ({
  totalTokens: 1_000,
  meteredTokens: metered,
  reportedTokens: 0,
  usedTokens: metered,
  warningFraction: 0.8,
  hardStop: true,
});

function storeWorld(agents: Agent[] = [], options: { maxWriteAttempts?: number } = {}) {
  const github = new FakeGitHub();
  github.seedRegistry(agents);
  const delays: number[] = [];
  const store = new AgentStore(github.asFactory(), {
    sleep: async (ms) => {
      delays.push(ms);
    },
    ...options,
  });
  return { github, store, delays };
}

/** Another process registers `id` on top of whatever the registry holds right now. */
const rivalRegisters = (github: FakeGitHub, id: string) => () =>
  github.rivalWrite(
    "registry.json",
    JSON.stringify([...github.registryAgents(), makeAgent(id)], null, 2)
  );

const outcomes = (github: FakeGitHub) => github.contentWrites.map((write) => write.outcome);
const ids = (github: FakeGitHub) =>
  github
    .registryAgents()
    .map((a) => a.id)
    .sort();

describe("AgentStore: a registry write answered with a 5xx", () => {
  it("that landed is a success, and the agent is in the registry once", async () => {
    const w = storeWorld();
    w.github.failContentWrites(SERVER_ERROR, { times: 1, landed: true });

    await w.store.createAgent(makeAgent("a"));

    expect(ids(w.github)).toEqual(["a"]);
    expect(outcomes(w.github)).toEqual(["committed"]);
    expect(w.delays).toEqual([]);
  });

  it("that did not land is replayed after a short wait and lands", async () => {
    const w = storeWorld();
    w.github.failContentWrites(SERVER_ERROR, { times: 1, landed: false });

    await w.store.createAgent(makeAgent("a"));

    expect(ids(w.github)).toEqual(["a"]);
    expect(outcomes(w.github)).toEqual(["rejected", "committed"]);
    expect(w.delays).toHaveLength(1);
    expect(w.delays[0]).toBeGreaterThanOrEqual(125);
    expect(w.delays[0]).toBeLessThanOrEqual(250);
  });

  it("that keeps failing surfaces GitHub's own error once the replays are used up", async () => {
    const w = storeWorld();
    w.github.rejectContentWrites(SERVER_ERROR);

    await expect(w.store.createAgent(makeAgent("a"))).rejects.toMatchObject({
      status: 500,
      message: "Internal Server Error",
    });

    expect(outcomes(w.github)).toEqual(Array(1 + MAX_AMBIGUOUS_REPLAYS).fill("rejected"));
    expect(w.delays).toHaveLength(MAX_AMBIGUOUS_REPLAYS);
    expect(ids(w.github)).toEqual([]);
  });

  it("replays within the attempt budget the call already has", async () => {
    const w = storeWorld([], { maxWriteAttempts: 2 });
    w.github.rejectContentWrites(SERVER_ERROR);

    await expect(w.store.createAgent(makeAgent("a"))).rejects.toMatchObject({ status: 500 });

    expect(outcomes(w.github)).toEqual(["rejected", "rejected"]);
  });

  it.each([
    [401, "Bad credentials"],
    [403, "Resource not accessible by integration"],
    [404, "Not Found"],
  ])(
    "is not replayed when GitHub answered %i: the write did not happen",
    async (status, message) => {
      const w = storeWorld();
      w.github.rejectContentWrites({ status, message });

      await expect(w.store.createAgent(makeAgent("a"))).rejects.toThrow(message);

      expect(outcomes(w.github)).toEqual(["rejected"]);
      expect(w.delays).toEqual([]);
    }
  );

  it("that landed, with a rival committing on top before the re-read, is still not a duplicate", async () => {
    const w = storeWorld();
    w.github.failContentWrites(SERVER_ERROR, {
      times: 1,
      landed: true,
      afterLanding: rivalRegisters(w.github, "rival"),
    });

    await w.store.createAgent(makeAgent("a"));

    expect(ids(w.github)).toEqual(["a", "rival"]);
    expect(outcomes(w.github)).toEqual(["committed"]);
  });

  it("that landed, with a re-read that lags behind it, is not applied twice", async () => {
    const w = storeWorld([makeAgent("a", { budget: budgetOf(0) })]);
    w.github.failContentWrites(SERVER_ERROR, { times: 1, landed: true });
    w.github.serveStaleReadsAfterWrite(1);

    const updated = await w.store.updateAgent("a", (fresh) => ({
      ...fresh,
      budget: budgetOf((fresh.budget?.meteredTokens ?? 0) + 5),
    }));

    // The replay ran on the lagging read, lost the swap, and the next read found the landing.
    expect(outcomes(w.github)).toEqual(["committed", "conflict"]);
    expect(updated.budget?.meteredTokens).toBe(5);
    expect(w.github.registryAgents()[0]?.budget?.meteredTokens).toBe(5);
  });

  it("surfaces the write's error, not the read's, when the re-read fails too", async () => {
    const w = storeWorld();
    let readsDown = false;
    w.github.failContentWrites(SERVER_ERROR, {
      times: 1,
      landed: true,
      afterLanding: () => {
        readsDown = true;
      },
    });
    const read = w.github.rest.repos.getContent;
    w.github.rest.repos.getContent = vi.fn(async (...args: Parameters<typeof read>) => {
      if (readsDown) throw Object.assign(new Error("Service Unavailable"), { status: 503 });
      return read(...args);
    }) as never;

    await expect(w.store.createAgent(makeAgent("a"))).rejects.toMatchObject({
      status: 500,
      message: "Internal Server Error",
    });
  });

  it("that landed leaves the record readable right after, whatever a lagging read says", async () => {
    // The agent is written in the order of `makeAgent`, which is not the order the registry's
    // schema parses it back in: a landing is recognised by the file's sha, not by its text.
    const w = storeWorld();
    const before = await w.github.rest.repos.getContent({
      owner: "test-owner",
      repo: "test-repo",
      path: "registry.json",
      ref: BRANCH,
    });
    w.github.failContentWrites(SERVER_ERROR, { times: 1, landed: true });
    await w.store.createAgent(makeAgent("a"));

    // GitHub serves the file as it was before the write, the way a lagging replica does.
    const read = w.github.rest.repos.getContent;
    w.github.rest.repos.getContent = vi.fn(async () => before) as never;

    expect((await w.store.getAgent("a"))?.id).toBe("a");
    w.github.rest.repos.getContent = read;
  });

  describe("idempotent removals report what they did", () => {
    it("removeAgent says it removed the agent although the replay finds it gone", async () => {
      const w = storeWorld([makeAgent("a")]);
      w.github.failContentWrites(SERVER_ERROR, {
        times: 1,
        landed: true,
        afterLanding: rivalRegisters(w.github, "rival"),
      });

      await expect(w.store.removeAgent("a")).resolves.toBe(true);

      expect(ids(w.github)).toEqual(["rival"]);
    });

    it("removeAgent of an agent that is not there still says so", async () => {
      const w = storeWorld([makeAgent("b")]);
      w.github.failContentWrites(SERVER_ERROR, { times: 1, landed: false });

      await expect(w.store.removeAgent("a")).resolves.toBe(false);
    });

    it("removeAgentCascade of a family a rival removed first, after losing the swap, reports nothing removed", async () => {
      const w = storeWorld([makeAgent("boss"), makeAgent("c1", { parentAgentId: "boss" })]);
      w.github.pauseWrites();
      const removal = w.store.removeAgentCascade("boss");
      await w.github.waitForPendingWrites(1);
      // Another process removes the whole family while this call's write is on its way.
      w.github.seedRegistry([]);
      w.github.releaseWrites();

      await expect(removal).resolves.toBe(0);
    });

    it("removeAgentCascade counts the agents of the commit that landed, not what the replay left", async () => {
      const w = storeWorld([
        makeAgent("boss"),
        makeAgent("c1", { parentAgentId: "boss" }),
        makeAgent("c2", { parentAgentId: "c1" }),
        makeAgent("other"),
      ]);
      w.github.failContentWrites(SERVER_ERROR, {
        times: 1,
        landed: true,
        afterLanding: rivalRegisters(w.github, "rival"),
      });

      await expect(w.store.removeAgentCascade("boss")).resolves.toBe(3);

      expect(ids(w.github)).toEqual(["other", "rival"]);
    });

    it("removeSubagents counts the subagents of the commit that landed", async () => {
      const w = storeWorld([
        makeAgent("boss"),
        makeAgent("c1", { parentAgentId: "boss" }),
        makeAgent("c2", { parentAgentId: "boss" }),
      ]);
      w.github.failContentWrites(SERVER_ERROR, {
        times: 1,
        landed: true,
        afterLanding: rivalRegisters(w.github, "rival"),
      });

      await expect(w.store.removeSubagents("boss")).resolves.toBe(2);

      expect(ids(w.github)).toEqual(["boss", "rival"]);
    });
  });
});

describe("AgentStore: a claim commit answered with an error", () => {
  const claimFor = (agentId: string, issueNumber = 7): IssueClaim => ({
    issueNumber,
    agentId,
    claimedAt: new Date().toISOString(),
    kind: "work",
  });
  const working = (issue: string) => (fresh: Agent) => ({
    ...fresh,
    currentTaskId: issue,
    status: "working" as const,
  });
  const claimsOf = (github: FakeGitHub): Record<string, { agentId: string }> => {
    const text = github.fileText(BRANCH, "claims.json");
    return text ? JSON.parse(text).claims : {};
  };
  const commitRequests = (github: FakeGitHub) =>
    github.graphql.mock.calls.filter(([query]) => FakeGitHub.isCommitOnBranch(query)).length;

  it.each([
    ["GitHub failed the mutation on its side", outcomeUnknown],
    ["GitHub answered 502", badGateway],
  ])("that landed (%s) is a success: one claim, one pointer, one commit", async (_name, error) => {
    const w = storeWorld([makeAgent("a")]);
    const before = w.github.commitCount(BRANCH);
    w.github.failCommits(error(), { times: 1, landed: true });

    const result = await w.store.acquireIssueClaimWithAgent(claimFor("a"), working("7"));

    expect(result).toMatchObject({ acquired: true });
    expect(Object.keys(claimsOf(w.github))).toEqual(["7"]);
    expect(w.github.registryAgents()[0]).toMatchObject({ currentTaskId: "7", status: "working" });
    expect(w.github.commitCount(BRANCH) - before).toBe(1);
    expect(w.delays).toEqual([]);
  });

  it("that did not land is replayed and lands", async () => {
    const w = storeWorld([makeAgent("a")]);
    const before = w.github.commitCount(BRANCH);
    w.github.failCommits(badGateway(), { times: 1, landed: false });

    const result = await w.store.acquireIssueClaimWithAgent(claimFor("a"), working("7"));

    expect(result).toMatchObject({ acquired: true });
    expect(w.github.commitCount(BRANCH) - before).toBe(1);
    expect(commitRequests(w.github)).toBe(2);
    expect(w.delays).toHaveLength(1);
  });

  it("that keeps failing surfaces the typed error of the last attempt after the replays", async () => {
    const w = storeWorld([makeAgent("a")]);
    const before = w.github.commitCount(BRANCH);
    const failure = outcomeUnknown();
    w.github.failCommits(failure, { times: 99, landed: false });

    await expect(w.store.acquireIssueClaimWithAgent(claimFor("a"), working("7"))).rejects.toBe(
      failure
    );

    expect(failure.mcpErrorCode).toBe(MCPErrorCode.GITHUB_OUTCOME_UNKNOWN);
    expect(commitRequests(w.github)).toBe(1 + MAX_AMBIGUOUS_REPLAYS);
    expect(w.delays).toHaveLength(MAX_AMBIGUOUS_REPLAYS);
    expect(w.github.commitCount(BRANCH)).toBe(before);
  });

  it("that landed, with a rival on top, does not refuse the claim it made because the agent already moved on", async () => {
    // A guard on the agent's state ("only a submission under review can be taken back"): the
    // replay finds the agent past it, because its own commit moved it.
    const w = storeWorld([makeAgent("a", { status: "needs_review", currentTaskId: "7" })]);
    w.github.failCommits(badGateway(), {
      times: 1,
      landed: true,
      afterLanding: rivalRegisters(w.github, "rival"),
    });

    const result = await w.store.acquireIssueClaimWithAgent(claimFor("a"), (fresh) =>
      fresh.status === "needs_review"
        ? { ...fresh, status: "working" as const }
        : { refuse: { code: "NOT_IN_REVIEW", message: "not awaiting review" } }
    );

    expect(result).toMatchObject({ acquired: true });
    expect(w.github.registryAgents().find((a) => a.id === "a")?.status).toBe("working");
  });

  it("a claim another agent took while the answer was lost is still refused", async () => {
    const w = storeWorld([makeAgent("a"), makeAgent("b")]);
    const rivalStore = new AgentStore(w.github.asFactory(), { sleep: async () => {} });
    // The commit of "a" fails without landing; "b" takes issue 7 during the wait before the replay.
    const waiting = new AgentStore(w.github.asFactory(), {
      sleep: async () => {
        await rivalStore.acquireIssueClaimWithAgent(claimFor("b"), working("7"));
      },
    });
    w.github.failCommits(badGateway(), { times: 1, landed: false });

    const result = await waiting.acquireIssueClaimWithAgent(claimFor("a"), working("7"));

    expect(result).toMatchObject({ acquired: false, holder: { agentId: "b" } });
    expect(claimsOf(w.github)["7"]?.agentId).toBe("b");
    expect(w.github.registryAgents().find((a) => a.id === "a")?.currentTaskId).toBeUndefined();
  });

  it("a release that landed is a success and reports the claim it dropped", async () => {
    const w = storeWorld([makeAgent("a")]);
    await w.store.acquireIssueClaimWithAgent(claimFor("a"), working("7"));
    w.github.failCommits(outcomeUnknown(), { times: 1, landed: true });

    const ended = await w.store.releaseIssueClaimWithAgent(7, ["a"], ["a"], (fresh) => ({
      ...fresh,
      currentTaskId: undefined,
      status: "idle" as const,
    }));

    expect(ended).toMatchObject({ ended: true, claim: { issueNumber: 7, agentId: "a" } });
    expect(claimsOf(w.github)).toEqual({});
    expect(w.github.registryAgents()[0]?.currentTaskId).toBeUndefined();
  });

  it("a registry file write that landed leaves no stale branch head for the next claim commit", async () => {
    const w = storeWorld([makeAgent("a")]);
    // This process now knows the branch head its claim commit produced.
    await w.store.acquireIssueClaimWithAgent(claimFor("a"), working("7"));
    w.github.failContentWrites(SERVER_ERROR, { times: 1, landed: true });
    // The write moves the branch, and its answer, which carried the new head, is lost.
    await w.store.updateAgent("a", (fresh) => ({
      ...fresh,
      lastHeartbeat: "2026-02-02T00:00:00.000Z",
    }));
    const before = commitRequests(w.github);

    const ended = await w.store.releaseIssueClaimWithAgent(7, ["a"], ["a"], (fresh) => ({
      ...fresh,
      currentTaskId: undefined,
      status: "idle" as const,
    }));

    // Started from a head read, not from the remembered one: no commit lost the swap.
    expect(ended).toMatchObject({ ended: true });
    expect(commitRequests(w.github) - before).toBe(1);
  });
});

describe("services over a registry write answered with a 5xx", () => {
  beforeEach(() => {
    clearItemHeartbeatTargets();
  });

  function serviceWorld(agents: Agent[]) {
    const closeIssue = vi.fn(async (_params?: unknown) => ({ data: {} }));
    const github = new FakeGitHub();
    github.seedRegistry(agents);
    const board = new BoardFake();
    board.addIssue({ number: 1, items: [{ id: "item-1", projectId: PROJECT }] });
    const factory = board.factory(github);
    vi.mocked(factory.getOctokit).mockReturnValue({
      rest: {
        ...github.rest,
        issues: {
          ...github.rest.issues,
          update: closeIssue,
          get: vi.fn(async () => ({ data: { state: "open" } })),
        },
      },
    } as never);
    const store = new AgentStore(factory, { sleep: async () => {} });
    const service = new TaskCheckoutService(
      factory,
      store,
      undefined,
      undefined,
      undefined,
      { ensure: vi.fn(async () => undefined) } as unknown as AgentFieldProvisioner,
      {
        get: async () => {
          const policy = defaultOpsPolicyDocument(new Date());
          return { ...policy, workLoop: { ...policy.workLoop, requireLinkedPr: false } };
        },
      }
    );
    return { github, board, store, service, closeIssue };
  }

  const registered = (github: FakeGitHub, id: string) =>
    github.registryAgents().find((a) => a.id === id);

  it("register: the agent whose registration landed is registered once", async () => {
    const w = storeWorld();
    w.github.failContentWrites(SERVER_ERROR, { times: 1, landed: true });

    const result = await new AgentRegistrationService(w.store).register({
      name: "worker",
      role: "engineer",
      runtime: "claude-code",
      capabilities: [],
    });

    expect(result.ok).toBe(true);
    expect(w.github.registryAgents()).toHaveLength(1);
    if (result.ok) expect(registered(w.github, result.agent.id)?.name).toBe("worker");
  });

  it("register: a registration that did not land is replayed and registers", async () => {
    const w = storeWorld();
    w.github.failContentWrites(SERVER_ERROR, { times: 3, landed: false });

    const result = await new AgentRegistrationService(w.store).register({
      name: "worker",
      role: "engineer",
      runtime: "claude-code",
      capabilities: [],
    });

    expect(result.ok).toBe(true);
    expect(w.github.registryAgents()).toHaveLength(1);
    expect(outcomes(w.github)).toEqual(["rejected", "rejected", "rejected", "committed"]);
  });

  it("checkout: a claim whose commit landed is a success and the agent holds the task", async () => {
    const w = serviceWorld([makeAgent("a")]);
    w.github.failCommits(outcomeUnknown(), { times: 1, landed: true });

    const result = await w.service.checkoutTask("a", { projectId: PROJECT });

    expect(result).toMatchObject({ success: true, issueNumber: 1 });
    expect(registered(w.github, "a")).toMatchObject({ currentTaskId: "1", status: "working" });
    expect(w.board.field("item-1", "agent_claimed_by")).toBe("a");
  });

  it("heartbeat: a registry beat that landed is a success", async () => {
    const w = serviceWorld([makeAgent("a")]);
    await w.service.checkoutTask("a", { projectId: PROJECT });
    w.github.failContentWrites(SERVER_ERROR, { times: 1, landed: true });

    const beat = await w.service.processHeartbeat({
      agentId: "a",
      taskId: "1",
      status: "blocked",
      progress: 10,
      blockerDescription: "waiting on review of the API shape",
      timestamp: new Date().toISOString(),
    });

    expect(beat.success).toBe(true);
    expect(registered(w.github, "a")?.status).toBe("blocked");
  });

  it("release: a release whose commit landed is a success and the task is free", async () => {
    const w = serviceWorld([makeAgent("a")]);
    await w.service.checkoutTask("a", { projectId: PROJECT });
    w.github.failCommits(badGateway(), { times: 1, landed: true });

    const released = await w.service.releaseTask("a", "1", "switching");

    expect(released.success).toBe(true);
    expect(registered(w.github, "a")?.currentTaskId).toBeUndefined();
    expect(w.board.field("item-1", "agent_claimed_by")).toBeUndefined();
  });

  it("complete: a completion whose commit landed is a success", async () => {
    const w = serviceWorld([makeAgent("a")]);
    await w.service.checkoutTask("a", { projectId: PROJECT });
    w.github.failCommits(badGateway(), { times: 1, landed: true });

    const done = await w.service.completeTask("a", "1", "done", { reviewedByMerge: true });

    expect(done.success).toBe(true);
    expect(registered(w.github, "a")?.currentTaskId).toBeUndefined();
    expect(w.board.field("item-1", "agent_status")).toBe("completed");
  });

  it("submit for review: a submission whose commit landed is a success", async () => {
    const w = serviceWorld([makeAgent("a")]);
    await w.service.checkoutTask("a", { projectId: PROJECT });
    w.github.failCommits(outcomeUnknown(), { times: 1, landed: true });

    const submitted = await w.service.submitForReview("a", "1", "ready");

    expect(submitted.success).toBe(true);
    expect(registered(w.github, "a")?.status).toBe("needs_review");
  });

  it("withdraw: taking a submission back whose commit landed is a success, even with a rival on top", async () => {
    const w = serviceWorld([makeAgent("a")]);
    await w.service.checkoutTask("a", { projectId: PROJECT });
    expect((await w.service.submitForReview("a", "1", "ready")).success).toBe(true);
    w.github.failCommits(badGateway(), {
      times: 1,
      landed: true,
      afterLanding: rivalRegisters(w.github, "rival"),
    });

    const withdrawn = await w.service.withdrawSubmission("1", "a");

    // The replay finds the agent working again and the claim its own: not "no longer in review".
    expect(withdrawn.success).toBe(true);
    expect(registered(w.github, "a")).toMatchObject({ currentTaskId: "1", status: "working" });
    expect(w.board.field("item-1", "agent_claimed_by")).toBe("a");
  });

  /** `a` submitted #1 for review; `r` is the reviewer. */
  async function submitted() {
    const w = serviceWorld([makeAgent("a"), makeAgent("r", { role: "reviewer" })]);
    await w.service.checkoutTask("a", { projectId: PROJECT });
    expect((await w.service.submitForReview("a", "1", "ready")).success).toBe(true);
    return w;
  }
  const landedWithRival = (w: { github: FakeGitHub }) =>
    w.github.failCommits(badGateway(), {
      times: 1,
      landed: true,
      afterLanding: rivalRegisters(w.github, "rival"),
    });

  it("approve: a verdict whose commit landed, with a rival on top, closes the issue", async () => {
    const w = await submitted();
    landedWithRival(w);

    const approved = await w.service.approveTask("r", "1");

    expect(approved).toMatchObject({ success: true });
    expect(w.closeIssue).toHaveBeenCalledWith(expect.objectContaining({ state: "closed" }));
    expect(w.board.field("item-1", "agent_status")).toBe("completed");
    expect(registered(w.github, "a")?.currentTaskId).toBeUndefined();
  });

  it("reject: a verdict whose commit landed, with a rival on top, returns the task to the pool", async () => {
    const w = await submitted();
    landedWithRival(w);

    const rejected = await w.service.rejectTask("r", "1", "needs tests");

    expect(rejected).toMatchObject({ success: true });
    expect(w.board.field("item-1", "agent_status")).toBe("unclaimed");
    expect(registered(w.github, "a")?.currentTaskId).toBeUndefined();
  });

  it("reclaim: a reclaim whose commit landed, with a rival on top, clears the board", async () => {
    const w = serviceWorld([makeAgent("a")]);
    await w.service.checkoutTask("a", { projectId: PROJECT });
    const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
    await w.store.updateAgent("a", (fresh) => ({ ...fresh, lastHeartbeat: old }));
    w.board.setField("item-1", "agent_heartbeat_at", old);
    landedWithRival(w);

    const sweep = await w.service.reclaimStaleTasks(30);

    expect(sweep.reclaimed).toBe(1);
    expect(w.board.field("item-1", "agent_claimed_by")).toBeUndefined();
    expect(w.board.field("item-1", "agent_status")).toBe("unclaimed");
  });

  it("budget: a debit whose write landed is counted once", async () => {
    const w = storeWorld([makeAgent("a", { budget: budgetOf(0) })]);
    const budgets = new AgentBudgetService(w.store, new UnpaidDebitLedger());
    w.github.failContentWrites(SERVER_ERROR, { times: 1, landed: true });

    const status = await budgets.recordMeteredUsage("a", 7);

    expect(status.meteredTokens).toBe(7);
    expect(w.github.registryAgents()[0]?.budget?.meteredTokens).toBe(7);
  });

  it("budget: a new total whose write did not land is written by the replay", async () => {
    const w = storeWorld([makeAgent("a", { budget: budgetOf(0) })]);
    const budgets = new AgentBudgetService(w.store, new UnpaidDebitLedger());
    w.github.failContentWrites(SERVER_ERROR, { times: 1, landed: false });

    const status = await budgets.setBudget("a", 5_000);

    expect(status.totalTokens).toBe(5_000);
    expect(w.github.registryAgents()[0]?.budget?.totalTokens).toBe(5_000);
  });

  it("deregister: removing an agent whose removal landed is a success", async () => {
    const w = storeWorld([makeAgent("a"), makeAgent("child", { parentAgentId: "a" })]);
    w.github.failContentWrites(SERVER_ERROR, { times: 1, landed: true });

    const removed = await new AgentRegistrationService(w.store).deregister("a");

    expect(removed.ok).toBe(true);
    expect(w.github.registryAgents()).toEqual([]);
  });
});
