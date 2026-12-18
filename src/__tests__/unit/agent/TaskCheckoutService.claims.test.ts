import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../../../domain/agent-orchestration-types";
import { defaultOpsPolicyDocument, type WorkLoopPolicy } from "../../../domain/policy";
import { AgentStore } from "../../../infrastructure/agent/AgentStore";
import { clearItemHeartbeatTargets } from "../../../infrastructure/agent/ItemHeartbeatStore";
import { AgentAssignmentService } from "../../../services/agent/AgentAssignmentService";
import { AgentBudgetService } from "../../../services/agent/AgentBudgetService";
import type { AgentFieldProvisioner } from "../../../services/agent/AgentFieldProvisioner";
import { TaskCheckoutService } from "../../../services/agent/TaskCheckoutService";
import { BoardFake, type BoardIssueSeed } from "../../helpers/BoardFake";
import { FakeGitHub } from "../../helpers/FakeGitHub";

/**
 * Task claims end to end: the real `AgentStore` (registry branch, sha
 * compare-and-swap) and the real `TaskCheckoutService` against a stateful
 * board. Only the GitHub boundary is faked.
 */

const PROJECT = "P1";
const instantly = async (): Promise<void> => {};
const HOUR = 3_600_000;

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
  return {
    number,
    items: [{ id: `item-${number}`, projectId: PROJECT }],
    ...overrides,
  };
}

function world(agents: Agent[], issues: BoardIssueSeed[], workLoop: Partial<WorkLoopPolicy> = {}) {
  const github = new FakeGitHub();
  github.seedRegistry(agents);
  const board = new BoardFake();
  for (const seed of issues) board.addIssue(seed);
  const factory = board.factory(github);

  const closeIssue = vi.fn(async () => ({ data: {} }));
  // Closing an issue is observable; everything else is the fake's.
  vi.mocked(factory.getOctokit).mockReturnValue({
    rest: { ...github.rest, issues: { ...github.rest.issues, update: closeIssue } },
  } as never);

  const store = new AgentStore(factory, { sleep: instantly });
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

describe("task claims", () => {
  beforeEach(() => {
    clearItemHeartbeatTargets();
  });

  describe("concurrent checkout of one issue", () => {
    it("lets exactly one of several agents take it; the rest get CLAIM_CONFLICT", async () => {
      const w = world([agent("a"), agent("b"), agent("c"), agent("d")], [issue(7)]);
      // Every agent has read the pool and picked #7 before anyone writes.
      w.board.holdPoolReads(4);

      const results = await Promise.all(
        ["a", "b", "c", "d"].map((id) => w.service.checkoutTask(id, { projectId: PROJECT }))
      );

      const winners = results.flatMap((r, i) => (r.success ? [["a", "b", "c", "d"][i]] : []));
      expect(winners).toHaveLength(1);
      expect(results.filter((r) => !r.success).map((r) => r.code)).toEqual([
        "CLAIM_CONFLICT",
        "CLAIM_CONFLICT",
        "CLAIM_CONFLICT",
      ]);

      // The registry never has two holders, and the board shows the registry's winner.
      const holder = winners[0] as string;
      expect(Object.values(w.claimsOnServer()).map((c) => c.agentId)).toEqual([holder]);
      expect(w.board.field("item-7", "agent_claimed_by")).toBe(holder);
      const agents = await w.store.listAgents();
      expect(agents.filter((a) => a.currentTaskId === "7").map((a) => a.id)).toEqual([holder]);
    });

    it("drops the registry claim when the board write fails, so the issue is not stuck", async () => {
      const w = world([agent("a"), agent("b")], [issue(7)]);
      w.board.rejectMutations(new Error("GraphQL 502"));

      await expect(w.service.checkoutTask("a", { projectId: PROJECT })).rejects.toThrow();
      expect(w.claimsOnServer()).toEqual({});

      w.board.rejectMutations(undefined);
      const next = await w.service.checkoutTask("b", { projectId: PROJECT });
      expect(next.success).toBe(true);
    });

    it("takes over a claim whose holder was deregistered", async () => {
      const w = world([agent("b")], [issue(22)]);
      await w.store.acquireIssueClaim({
        issueNumber: 22,
        agentId: "ghost",
        claimedAt: new Date().toISOString(),
        kind: "work",
      });

      const result = await w.service.checkoutTask("b", { projectId: PROJECT });

      expect(result.success).toBe(true);
      expect(w.claimsOnServer()["22"]?.agentId).toBe("b");
    });
  });

  describe("an agent that is not the holder", () => {
    /** `a` holds #7 properly; `b` is a loser of an old race that still has #7 in its record. */
    async function holderAndLoser() {
      // The PR gate is off: it is not what these tests are about.
      const w = world([agent("a"), agent("b")], [issue(7)], { requireLinkedPr: false });
      const taken = await w.service.checkoutTask("a", { projectId: PROJECT });
      expect(taken.success).toBe(true);
      const strand = async (lastHeartbeat?: string) => {
        await w.store.updateAgent("b", (fresh) => ({
          ...fresh,
          currentTaskId: "7",
          currentTaskTitle: "Task 7",
          status: "working",
          ...(lastHeartbeat ? { lastHeartbeat } : {}),
        }));
      };
      const holderIntact = async () => {
        expect(w.board.field("item-7", "agent_claimed_by")).toBe("a");
        expect(w.board.field("item-7", "agent_status")).toBe("in_progress");
        expect(w.claimsOnServer()["7"]?.agentId).toBe("a");
        expect((await w.store.getAgent("a"))?.currentTaskId).toBe("7");
      };
      return { ...w, strand, holderIntact };
    }

    it("cannot release the holder's claim (CLAIM_LOST) and stops pointing at the task", async () => {
      const w = await holderAndLoser();
      await w.strand();

      const result = await w.service.releaseTask("b", "7", "giving up");

      expect(result).toMatchObject({ success: false, code: "CLAIM_LOST" });
      await w.holderIntact();
      expect((await w.store.getAgent("b"))?.currentTaskId).toBeUndefined();
    });

    it("cannot complete the holder's task: the issue stays open and the claim stays", async () => {
      const w = await holderAndLoser();
      await w.strand();

      const result = await w.service.completeTask("b", "7", "done", { reviewedByMerge: true });

      expect(result).toMatchObject({ success: false, code: "CLAIM_LOST" });
      expect(w.closeIssue).not.toHaveBeenCalled();
      await w.holderIntact();
    });

    it("cannot submit the holder's task for review", async () => {
      const w = await holderAndLoser();
      await w.strand();

      const result = await w.service.submitForReview("b", "7", "ready");

      expect(result).toMatchObject({ success: false, code: "CLAIM_LOST" });
      await w.holderIntact();
    });

    it("is reclaimed when stale without touching the holder's claim", async () => {
      const w = await holderAndLoser();
      await w.strand(new Date(Date.now() - 2 * HOUR).toISOString());

      await w.service.reclaimStaleTasks(30);

      expect((await w.store.getAgent("b"))?.currentTaskId).toBeUndefined();
      await w.holderIntact();
    });
  });

  describe("an issue tracked on two boards", () => {
    it("releases the claim on the board it was written to, not on whichever lists first", async () => {
      const w = world(
        [agent("a")],
        [
          issue(9, {
            items: [
              { id: "item-9-p1", projectId: "P1", fields: { agent_status: "blocked" } },
              { id: "item-9-p2", projectId: "P2" },
            ],
          }),
        ]
      );
      const taken = await w.service.checkoutTask("a", { projectId: "P2" });
      expect(taken.success).toBe(true);
      expect(w.board.field("item-9-p2", "agent_claimed_by")).toBe("a");

      const released = await w.service.releaseTask("a", "9");

      expect(released.success).toBe(true);
      expect(w.board.field("item-9-p2", "agent_claimed_by")).toBeUndefined();
      expect(w.board.field("item-9-p2", "agent_status")).toBe("unclaimed");
      // The other board was never part of the claim.
      expect(w.board.field("item-9-p1", "agent_status")).toBe("blocked");
      expect(w.claimsOnServer()).toEqual({});
    });
  });

  describe("review queue", () => {
    /** `w` submitted #5 for review (board status review, unclaimed). */
    function submittedWork() {
      return world(
        [
          agent("w", { status: "needs_review", currentTaskId: "5" }),
          agent("r"),
          agent("r2"),
          agent("x"),
        ],
        [
          issue(5, {
            items: [{ id: "item-5", projectId: PROJECT, fields: { agent_status: "review" } }],
          }),
        ]
      );
    }

    it("a reviewer's claim keeps the item in review and hides it from workers", async () => {
      const w = submittedWork();

      const taken = await w.service.checkoutTask("r", { projectId: PROJECT, reviewQueue: true });

      expect(taken.success).toBe(true);
      expect(w.board.field("item-5", "agent_status")).toBe("review");
      expect(w.board.field("item-5", "agent_claimed_by")).toBe("r");
      const worker = await w.service.checkoutTask("x", { projectId: PROJECT });
      expect(worker).toMatchObject({ success: false, code: "NO_TASK_AVAILABLE" });
    });

    it("pinning a task that is in the project but was never submitted is NOT_IN_REVIEW, not 'not in the project'", async () => {
      const w = world(
        [agent("w"), agent("r")],
        [issue(6, { items: [{ id: "item-6", projectId: PROJECT }] })]
      );
      const worked = await w.service.checkoutTask("w", { projectId: PROJECT, issueNumber: 6 });
      expect(worked.success).toBe(true);

      const pinned = await w.service.checkoutTask("r", {
        projectId: PROJECT,
        issueNumber: 6,
        reviewQueue: true,
      });

      expect(pinned).toMatchObject({ success: false, code: "NOT_IN_REVIEW" });
      expect(pinned.message).toMatch(/not awaiting review/);
    });

    it("a pinned task that is not on the board at all stays ISSUE_NOT_IN_PROJECT", async () => {
      const w = world([agent("r")], [issue(6, { items: [{ id: "item-6", projectId: PROJECT }] })]);

      const pinned = await w.service.checkoutTask("r", {
        projectId: PROJECT,
        issueNumber: 99,
        reviewQueue: true,
      });

      expect(pinned).toMatchObject({ success: false, code: "ISSUE_NOT_IN_PROJECT" });
    });

    it("releasing a review claim returns the item to the review queue, not to the worker pool", async () => {
      const w = submittedWork();
      await w.service.checkoutTask("r", { projectId: PROJECT, reviewQueue: true });

      const released = await w.service.releaseTask("r", "5");

      expect(released.success).toBe(true);
      expect(w.board.field("item-5", "agent_status")).toBe("review");
      expect(w.board.field("item-5", "agent_claimed_by")).toBeUndefined();
      expect(w.claimsOnServer()).toEqual({});
      const worker = await w.service.checkoutTask("x", { projectId: PROJECT });
      expect(worker).toMatchObject({ success: false, code: "NO_TASK_AVAILABLE" });
      const next = await w.service.checkoutTask("r2", { projectId: PROJECT, reviewQueue: true });
      expect(next).toMatchObject({ success: true, issueNumber: 5 });
    });

    it("reclaiming a silent reviewer returns the item to the review queue", async () => {
      const w = submittedWork();
      await w.service.checkoutTask("r", { projectId: PROJECT, reviewQueue: true });
      const longAgo = new Date(Date.now() - 2 * HOUR).toISOString();
      await w.store.updateAgent("r", (fresh) => ({ ...fresh, lastHeartbeat: longAgo }));
      w.board.setField("item-5", "agent_heartbeat_at", longAgo);

      const sweep = await w.service.reclaimStaleTasks(30);

      expect(sweep.reclaimed).toBe(1);
      expect(w.board.field("item-5", "agent_status")).toBe("review");
      expect(w.board.field("item-5", "agent_claimed_by")).toBeUndefined();
      const worker = await w.service.checkoutTask("x", { projectId: PROJECT });
      expect(worker).toMatchObject({ success: false, code: "NO_TASK_AVAILABLE" });
    });

    it("a claimed review item does not block the queue, and the oldest free one comes first", async () => {
      const review = { agent_status: "review" };
      const w = world(
        [
          agent("r"),
          agent("s2", { status: "needs_review", currentTaskId: "2" }),
          agent("s3", { status: "needs_review", currentTaskId: "3" }),
        ],
        [
          issue(1, {
            createdAt: "2026-01-01T00:00:00Z",
            items: [
              {
                id: "item-1",
                projectId: PROJECT,
                fields: { ...review, agent_claimed_by: "author" },
              },
            ],
          }),
          issue(2, {
            createdAt: "2026-02-01T00:00:00Z",
            items: [{ id: "item-2", projectId: PROJECT, fields: review }],
          }),
          issue(3, {
            createdAt: "2026-01-15T00:00:00Z",
            items: [{ id: "item-3", projectId: PROJECT, fields: review }],
          }),
        ]
      );

      const first = await w.service.checkoutTask("r", { projectId: PROJECT, reviewQueue: true });

      expect(first).toMatchObject({ success: true, issueNumber: 3 });
    });
  });

  describe("direct assignment", () => {
    it("refuses an issue with an open blocker unless skipBlocked is false", async () => {
      const w = world([agent("a")], [issue(8, { openBlockers: [3] })]);

      const refused = await w.service.checkoutTask("a", { projectId: PROJECT, issueNumber: 8 });
      expect(refused).toMatchObject({ success: false, code: "TASK_BLOCKED" });
      expect(w.board.field("item-8", "agent_claimed_by")).toBeUndefined();

      const forced = await w.service.checkoutTask("a", {
        projectId: PROJECT,
        issueNumber: 8,
        skipBlocked: false,
      });
      expect(forced.success).toBe(true);
    });

    it("refuses an issue that is in review instead of flipping it to in progress", async () => {
      const w = world(
        [agent("a")],
        [
          issue(9, {
            items: [{ id: "item-9", projectId: PROJECT, fields: { agent_status: "review" } }],
          }),
        ]
      );

      const refused = await w.service.checkoutTask("a", { projectId: PROJECT, issueNumber: 9 });

      expect(refused).toMatchObject({ success: false, code: "TASK_NOT_CLAIMABLE" });
      expect(w.board.field("item-9", "agent_status")).toBe("review");
      expect(w.board.field("item-9", "agent_claimed_by")).toBeUndefined();
    });

    it("smart_assign never hands out a blocked issue and says why it skipped it", async () => {
      const ts = ["typescript"];
      const w = world(
        [agent("a"), agent("b")],
        [
          issue(10, { labels: ts, body: "Blocked by #11" }),
          issue(11, { labels: ts }),
          issue(12, { labels: ts, openBlockers: [11] }),
          issue(13, { labels: ts }),
        ]
      );
      const assignment = new AgentAssignmentService(
        w.factory,
        w.store,
        new AgentBudgetService(w.store),
        w.service
      );

      const result = await assignment.smartAssign({ projectId: PROJECT });

      const assigned = result.assignments.map((a) => a.issueNumber).sort();
      expect(assigned).toEqual([11, 13]);
      expect(result.skippedIssues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ issueNumber: 10, reason: "blocked" }),
          expect.objectContaining({ issueNumber: 12, reason: "blocked" }),
        ])
      );
      expect(w.board.field("item-10", "agent_claimed_by")).toBeUndefined();
      expect(w.board.field("item-12", "agent_claimed_by")).toBeUndefined();
    });
  });

  describe("orphan claims", () => {
    it("frees a board claim nobody holds, after a dry run that writes nothing", async () => {
      const w = world(
        [agent("a")],
        [
          issue(20, {
            items: [
              {
                id: "item-20",
                projectId: PROJECT,
                fields: { agent_claimed_by: "ghost", agent_status: "in_progress" },
              },
            ],
          }),
        ]
      );

      const preview = await w.service.releaseOrphanClaim("20", { dryRun: true });
      expect(preview).toMatchObject({ success: true, dryRun: true });
      expect(preview.released).toEqual([
        expect.objectContaining({ layer: "board", holder: "ghost" }),
      ]);
      expect(w.board.field("item-20", "agent_claimed_by")).toBe("ghost");

      const freed = await w.service.releaseOrphanClaim("20");
      expect(freed.success).toBe(true);
      expect(w.board.field("item-20", "agent_claimed_by")).toBeUndefined();
      expect(w.board.field("item-20", "agent_status")).toBe("unclaimed");

      const next = await w.service.checkoutTask("a", { projectId: PROJECT });
      expect(next).toMatchObject({ success: true, issueNumber: 20 });
    });

    it("refuses to free a claim a registered agent still holds", async () => {
      const w = world([agent("a")], [issue(21)]);
      await w.service.checkoutTask("a", { projectId: PROJECT });

      const refused = await w.service.releaseOrphanClaim("21");

      expect(refused).toMatchObject({ success: false, code: "CLAIM_HELD" });
      expect(w.board.field("item-21", "agent_claimed_by")).toBe("a");
      expect(w.claimsOnServer()["21"]?.agentId).toBe("a");
    });
  });
});
