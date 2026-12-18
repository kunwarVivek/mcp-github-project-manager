import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../../../domain/agent-orchestration-types";
import { defaultOpsPolicyDocument, type WorkLoopPolicy } from "../../../domain/policy";
import { AgentKeyInUseError, AgentStore } from "../../../infrastructure/agent/AgentStore";
import { clearItemHeartbeatTargets } from "../../../infrastructure/agent/ItemHeartbeatStore";
import { AgentBudgetService } from "../../../services/agent/AgentBudgetService";
import type { AgentFieldProvisioner } from "../../../services/agent/AgentFieldProvisioner";
import { TaskCheckoutService } from "../../../services/agent/TaskCheckoutService";
import { BoardFake, type BoardIssueSeed } from "../../helpers/BoardFake";
import { FakeGitHub } from "../../helpers/FakeGitHub";

/**
 * The review handoff, the registry-vs-board claim projection and the reaper under races and
 * crashes: the real `AgentStore` (registry branch, sha compare-and-swap) and the real
 * `TaskCheckoutService` against a stateful board. Only the GitHub boundary is faked.
 */

const PROJECT = "P1";
const instantly = async (): Promise<void> => {};
const HOUR = 3_600_000;
const longAgo = (): string => new Date(Date.now() - 2 * HOUR).toISOString();

function agent(id: string, overrides: Partial<Agent> = {}): Agent {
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

function issue(number: number, overrides: Partial<BoardIssueSeed> = {}): BoardIssueSeed {
  return { number, items: [{ id: `item-${number}`, projectId: PROJECT }], ...overrides };
}

/** An item already in `review` on the board (its submitter is a `needs_review` record). */
function inReview(number: number, overrides: Partial<BoardIssueSeed> = {}): BoardIssueSeed {
  return issue(number, {
    items: [{ id: `item-${number}`, projectId: PROJECT, fields: { agent_status: "review" } }],
    ...overrides,
  });
}

/** Lets `parties` callers through only once all of them have arrived. */
function barrier(parties: number): () => Promise<void> {
  let arrived = 0;
  const waiters: Array<() => void> = [];
  return async () => {
    if (arrived >= parties) return;
    arrived++;
    await new Promise<void>((resolve) => {
      waiters.push(resolve);
      if (waiters.length >= parties) for (const release of waiters) release();
    });
  };
}

function world(
  agents: Agent[],
  issues: BoardIssueSeed[],
  workLoop: Partial<WorkLoopPolicy> = { requireLinkedPr: false },
  gatePolicy?: () => Promise<void>
) {
  const github = new FakeGitHub();
  github.seedRegistry(agents);
  const board = new BoardFake();
  for (const seed of issues) board.addIssue(seed);
  const factory = board.factory(github);

  const closeIssue = vi.fn(async (_params?: unknown) => ({ data: {} }));
  vi.mocked(factory.getOctokit).mockReturnValue({
    rest: { ...github.rest, issues: { ...github.rest.issues, update: closeIssue } },
  } as never);

  const store = new AgentStore(factory, { sleep: instantly });
  const service = new TaskCheckoutService(
    factory,
    store,
    undefined,
    new AgentBudgetService(store),
    undefined,
    { ensure: vi.fn(async () => undefined) } as unknown as AgentFieldProvisioner,
    {
      get: async () => {
        await gatePolicy?.();
        const policy = defaultOpsPolicyDocument(new Date());
        return { ...policy, workLoop: { ...policy.workLoop, ...workLoop } };
      },
    }
  );

  const claimsOnServer = (): Record<string, { agentId: string; kind: string }> => {
    const text = github.fileText("agent-registry", "claims.json");
    return text ? JSON.parse(text).claims : {};
  };
  return { github, board, factory, store, service, closeIssue, claimsOnServer };
}

/** The registry's claim of `issueNumber` for `agentId`, as a checkout commits it, but with no board write. */
async function commitClaimOnly(store: AgentStore, agentId: string, issueNumber: number) {
  const claimedAt = new Date().toISOString();
  const acquired = await store.acquireIssueClaimWithAgent(
    {
      issueNumber,
      agentId,
      claimedAt,
      kind: "work",
      projectId: PROJECT,
      itemId: `item-${issueNumber}`,
    },
    (fresh) => ({
      ...fresh,
      currentTaskId: String(issueNumber),
      currentTaskTitle: `Task ${issueNumber}`,
      status: "working",
      lastHeartbeat: claimedAt,
    })
  );
  expect(acquired).toMatchObject({ acquired: true });
}

describe("review handoff races", () => {
  beforeEach(() => {
    clearItemHeartbeatTargets();
  });

  describe("a submitter retrying after a reviewer holds the review claim", () => {
    async function submittedAndClaimed() {
      const w = world([agent("w"), agent("r")], [issue(5)]);
      expect((await w.service.checkoutTask("w", { projectId: PROJECT })).success).toBe(true);
      expect((await w.service.submitForReview("w", "5", "ready")).success).toBe(true);
      const review = await w.service.checkoutTask("r", { projectId: PROJECT, reviewQueue: true });
      expect(review).toMatchObject({ success: true, issueNumber: 5 });
      const submitter = async () => (await w.store.getAgent("w")) as Agent;
      return { ...w, submitter };
    }

    it("submit_for_review is an idempotent success that writes nothing and keeps the submission", async () => {
      const w = await submittedAndClaimed();
      const before = JSON.stringify(await w.store.listAgents());
      const commentsBefore = w.github.comments.get(5)?.length ?? 0;

      const retry = await w.service.submitForReview("w", "5", "ready");

      expect(retry.success).toBe(true);
      expect(JSON.stringify(await w.store.listAgents())).toBe(before);
      expect(w.github.comments.get(5)?.length ?? 0).toBe(commentsBefore);
      expect(await w.submitter()).toMatchObject({ currentTaskId: "5", status: "needs_review" });
    });

    it("release_task is refused for a submitter (withdraw_submission is the way back) and keeps the pointer", async () => {
      const w = await submittedAndClaimed();

      const release = await w.service.releaseTask("w", "5", "giving up");

      expect(release).toMatchObject({ success: false, code: "CLAIM_HELD" });
      expect(release.message).toContain("withdraw_submission");
      expect(await w.submitter()).toMatchObject({ currentTaskId: "5", status: "needs_review" });
      expect(w.claimsOnServer()["5"]?.agentId).toBe("r");
    });

    it("a claim-lost refusal never drops a needs_review pointer, so the reviewer can still approve", async () => {
      const w = await submittedAndClaimed();

      const complete = await w.service.completeTask("w", "5", "done", { reviewedByMerge: true });

      expect(complete).toMatchObject({ success: false, code: "CLAIM_LOST" });
      expect(await w.submitter()).toMatchObject({ currentTaskId: "5", status: "needs_review" });
      const approved = await w.service.approveTask("r", "5");
      expect(approved.success).toBe(true);
      expect(w.closeIssue).toHaveBeenCalledTimes(1);
      expect((await w.submitter()).currentTaskId).toBeUndefined();
    });
  });

  describe("submit racing the same agent's release", () => {
    it("submit racing the same agent's release answers NOT_TASK_OWNER and leaves the board unclaimed", async () => {
      let release: (() => Promise<unknown>) | undefined;
      const w = world([agent("w")], [issue(5)], { requireLinkedPr: false }, async () => {
        const run = release;
        release = undefined;
        await run?.();
      });
      expect((await w.service.checkoutTask("w", { projectId: PROJECT })).success).toBe(true);
      // The release lands after submit's read of the agent (the policy read follows it).
      release = () => w.service.releaseTask("w", "5", "switching");
      const comments = vi.spyOn(w.factory.getOctokit().rest.issues, "createComment");

      const submitted = await w.service.submitForReview("w", "5", "ready");

      expect(submitted).toMatchObject({ success: false, code: "NOT_TASK_OWNER" });
      expect(w.board.field("item-5", "agent_status")).toBe("unclaimed");
      expect(w.board.field("item-5", "agent_claimed_by")).toBeUndefined();
      expect((await w.store.getAgent("w"))?.currentTaskId).toBeUndefined();
      expect(comments).not.toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.stringContaining("Work Submitted for Review") })
      );
    });
  });

  describe("concurrent verdicts", () => {
    function submittedWork(gate?: () => Promise<void>) {
      return world(
        [agent("w", { status: "needs_review", currentTaskId: "5" }), agent("r"), agent("r2")],
        [inReview(5)],
        { requireLinkedPr: false },
        gate
      );
    }

    it("two approvals: exactly one wins, the loser is refused NOT_IN_REVIEW and never closes the issue", async () => {
      // Both have read the task as awaiting review before either commits.
      const w = submittedWork(barrier(2));

      const [a, b] = await Promise.all([
        w.service.approveTask("r", "5"),
        w.service.approveTask("r2", "5"),
      ]);

      expect([a.success, b.success].filter(Boolean)).toHaveLength(1);
      // The loser got past the pre-check and lost at the atomic guard, not at the pre-check.
      expect([a, b].find((r) => !r.success)).toMatchObject({
        code: "NOT_IN_REVIEW",
        message: expect.stringContaining("a verdict was recorded"),
      });
      expect(w.closeIssue).toHaveBeenCalledTimes(1);
      expect(w.board.field("item-5", "agent_status")).toBe("completed");
      expect((await w.store.getAgent("w"))?.currentTaskId).toBeUndefined();
    });

    it("an approval racing a rejection: one verdict is recorded, the other touches neither the issue nor the board", async () => {
      const w = submittedWork(barrier(2));

      const [approve, reject] = await Promise.all([
        w.service.approveTask("r", "5"),
        w.service.rejectTask("r2", "5", "tests are missing"),
      ]);

      expect([approve.success, reject.success].filter(Boolean)).toHaveLength(1);
      if (approve.success) {
        expect(reject).toMatchObject({ success: false, code: "NOT_IN_REVIEW" });
        expect(w.closeIssue).toHaveBeenCalledTimes(1);
        expect(w.board.field("item-5", "agent_status")).toBe("completed");
      } else {
        expect(approve).toMatchObject({ success: false, code: "NOT_IN_REVIEW" });
        expect(w.closeIssue).not.toHaveBeenCalled();
        expect(w.board.field("item-5", "agent_status")).toBe("unclaimed");
      }
    });

    it("an approval whose issue cannot be closed puts the submission back, so the verdict can be retried", async () => {
      const w = submittedWork();
      expect(
        (await w.service.checkoutTask("r", { projectId: PROJECT, reviewQueue: true })).success
      ).toBe(true);
      w.closeIssue.mockRejectedValueOnce(new Error("503"));

      const failed = await w.service.approveTask("r", "5");

      expect(failed).toMatchObject({ success: false, code: "CLOSE_FAILED" });
      expect(await w.store.getAgent("w")).toMatchObject({
        currentTaskId: "5",
        status: "needs_review",
      });
      expect(w.claimsOnServer()).toEqual({});
      // The reviewer's board claim went back to the queue; the item is still in review.
      expect(w.board.field("item-5", "agent_status")).toBe("review");
      expect(w.board.field("item-5", "agent_claimed_by")).toBeUndefined();

      const retried = await w.service.approveTask("r2", "5");
      expect(retried.success).toBe(true);
      expect(w.closeIssue).toHaveBeenCalledTimes(2);
      expect((await w.store.getAgent("w"))?.currentTaskId).toBeUndefined();
    });

    it("a rejection whose board clear fails puts the submission back", async () => {
      const w = submittedWork();
      w.board.rejectMutations(new Error("GraphQL 502"));

      const failed = await w.service.rejectTask("r", "5", "needs work");

      expect(failed).toMatchObject({ success: false, code: "CLAIM_CLEAR_FAILED" });
      expect(await w.store.getAgent("w")).toMatchObject({
        currentTaskId: "5",
        status: "needs_review",
      });
      w.board.rejectMutations(undefined);
      expect((await w.service.rejectTask("r", "5", "needs work")).success).toBe(true);
    });
  });

  describe("the review queue", () => {
    it("skips a review the caller cannot approve instead of returning it again", async () => {
      const w = world(
        [
          agent("boss"),
          agent("kid", { parentAgentId: "boss", status: "needs_review", currentTaskId: "5" }),
          agent("x", { status: "needs_review", currentTaskId: "6" }),
        ],
        [
          inReview(5, { createdAt: "2026-01-01T00:00:00Z" }),
          inReview(6, { createdAt: "2026-02-01T00:00:00Z" }),
        ]
      );

      // #5 is the oldest, but boss is its submitter's ancestor.
      const taken = await w.service.checkoutTask("boss", { projectId: PROJECT, reviewQueue: true });

      expect(taken).toMatchObject({ success: true, issueNumber: 6 });
    });

    it("a reviewer's heartbeat never moves its review claim's item out of review", async () => {
      const w = world(
        [agent("w", { status: "needs_review", currentTaskId: "5" }), agent("r")],
        [inReview(5)]
      );
      expect(
        (await w.service.checkoutTask("r", { projectId: PROJECT, reviewQueue: true })).success
      ).toBe(true);

      const beat = await w.service.processHeartbeat({
        agentId: "r",
        status: "blocked",
        timestamp: new Date().toISOString(),
      });

      expect(beat.success).toBe(true);
      expect(w.board.field("item-5", "agent_status")).toBe("review");
      expect(w.board.field("item-5", "agent_claimed_by")).toBe("r");
    });
  });
});

describe("a crash between the registry commit and the board projection", () => {
  beforeEach(() => {
    clearItemHeartbeatTargets();
  });

  it("checkout_task by the claim's holder restores the projection and answers success", async () => {
    const w = world([agent("a")], [issue(7)]);
    await commitClaimOnly(w.store, "a", 7);
    expect(w.board.field("item-7", "agent_claimed_by")).toBeUndefined();

    const result = await w.service.checkoutTask("a", { projectId: PROJECT });

    expect(result).toMatchObject({ success: true, issueNumber: 7 });
    expect(w.board.field("item-7", "agent_claimed_by")).toBe("a");
    expect(w.board.field("item-7", "agent_status")).toBe("in_progress");
    expect(w.claimsOnServer()["7"]?.agentId).toBe("a");
    // Once projected, the same call is the ordinary refusal.
    expect(await w.service.checkoutTask("a", { projectId: PROJECT })).toMatchObject({
      success: false,
      code: "TASK_ALREADY_HELD",
    });
  });

  it("a heartbeat restores the projection instead of reporting CLAIM_LOST", async () => {
    const w = world([agent("a")], [issue(7)]);
    await commitClaimOnly(w.store, "a", 7);

    const beat = await w.service.processHeartbeat({
      agentId: "a",
      status: "working",
      timestamp: new Date().toISOString(),
    });

    expect(beat.success).toBe(true);
    expect(w.board.field("item-7", "agent_claimed_by")).toBe("a");
  });

  it("a heartbeat for a task the registry gave to another agent is still CLAIM_LOST and writes nothing", async () => {
    const w = world([agent("a"), agent("b")], [issue(7)]);
    await commitClaimOnly(w.store, "b", 7);
    await w.store.updateAgent("a", (fresh) => ({
      ...fresh,
      currentTaskId: "7",
      status: "working",
    }));

    const beat = await w.service.processHeartbeat({
      agentId: "a",
      status: "working",
      timestamp: new Date().toISOString(),
    });

    expect(beat).toMatchObject({ success: false, code: "CLAIM_LOST" });
    expect(w.board.field("item-7", "agent_claimed_by")).toBeUndefined();
  });
});

describe("the stale reaper", () => {
  beforeEach(() => {
    clearItemHeartbeatTargets();
  });

  /** `a` holds #7 and has been silent for two hours, on the registry and on its board item. */
  async function silentHolder() {
    const w = world([agent("a")], [issue(7)]);
    expect((await w.service.checkoutTask("a", { projectId: PROJECT })).success).toBe(true);
    const old = longAgo();
    await w.store.updateAgent("a", (fresh) => ({ ...fresh, lastHeartbeat: old }));
    w.board.setField("item-7", "agent_heartbeat_at", old);
    return w;
  }

  it("leaves a holder that beat on its item after the stale lookup untouched", async () => {
    const w = await silentHolder();
    const real = w.board.graphql.getMockImplementation() as (
      query: string,
      vars?: Record<string, unknown>
    ) => Promise<unknown>;
    let beatReads = 0;
    w.board.graphql.mockImplementation(async (query, vars) => {
      // The second heartbeat read is the re-check right before the reclaim.
      if (query.includes("i0: issue(") && ++beatReads === 2) {
        w.board.setField("item-7", "agent_heartbeat_at", new Date().toISOString());
      }
      return real(query, vars);
    });

    const sweep = await w.service.reclaimStaleTasks(30);

    expect(sweep.reclaimed).toBe(0);
    expect((await w.store.getAgent("a"))?.currentTaskId).toBe("7");
    expect(w.claimsOnServer()["7"]?.agentId).toBe("a");
    expect(w.board.field("item-7", "agent_claimed_by")).toBe("a");
  });

  it("clears the board only after the guarded commit: a holder that moved on keeps its board claim", async () => {
    const w = await silentHolder();
    const real = w.store.releaseIssueClaimWithAgent.bind(w.store);
    vi.spyOn(w.store, "releaseIssueClaimWithAgent").mockImplementation(async (...args) => {
      // The holder beats on the registry between the reaper's last look and its commit.
      await w.store.updateAgent("a", (fresh) => ({
        ...fresh,
        lastHeartbeat: new Date().toISOString(),
      }));
      return real(...args);
    });

    const sweep = await w.service.reclaimStaleTasks(30);

    expect(sweep.reclaimed).toBe(0);
    expect(w.board.field("item-7", "agent_claimed_by")).toBe("a");
    expect(w.board.field("item-7", "agent_status")).toBe("in_progress");
    expect(w.claimsOnServer()["7"]?.agentId).toBe("a");
    expect((await w.store.getAgent("a"))?.currentTaskId).toBe("7");
  });

  it("puts the claim back when the board clear fails, and the next sweep reclaims it", async () => {
    const w = await silentHolder();
    w.board.rejectMutations(new Error("GraphQL 502"));

    const failed = await w.service.reclaimStaleTasks(30);

    expect(failed.reclaimed).toBe(0);
    expect(failed.failures).toHaveLength(1);
    expect(w.claimsOnServer()["7"]?.agentId).toBe("a");
    expect(await w.store.getAgent("a")).toMatchObject({ currentTaskId: "7", status: "working" });

    w.board.rejectMutations(undefined);
    const retried = await w.service.reclaimStaleTasks(30);

    expect(retried.reclaimed).toBe(1);
    expect(w.claimsOnServer()).toEqual({});
    expect(w.board.field("item-7", "agent_claimed_by")).toBeUndefined();
    expect(w.board.field("item-7", "agent_status")).toBe("unclaimed");
  });
});

describe("AgentStore.createAgent", () => {
  it("refuses a second record for an identity another process already registered", async () => {
    const github = new FakeGitHub();
    github.seedRegistry([agent("first", { agentKey: "coder:claude-code:local" })]);
    const store = new AgentStore(github.asFactory(), { sleep: instantly });

    await expect(
      store.createAgent(agent("second", { agentKey: "coder:claude-code:local" }))
    ).rejects.toBeInstanceOf(AgentKeyInUseError);

    expect((await store.listAgents()).map((a) => a.id)).toEqual(["first"]);
  });
});
