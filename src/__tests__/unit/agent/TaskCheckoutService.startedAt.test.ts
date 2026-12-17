import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../../../domain/agent-orchestration-types";
import { defaultOpsPolicyDocument } from "../../../domain/policy";
import { AgentStore } from "../../../infrastructure/agent/AgentStore";
import { clearItemHeartbeatTargets } from "../../../infrastructure/agent/ItemHeartbeatStore";
import type { AgentFieldProvisioner } from "../../../services/agent/AgentFieldProvisioner";
import { TaskCheckoutService } from "../../../services/agent/TaskCheckoutService";
import { BoardFake, type BoardIssueSeed } from "../../helpers/BoardFake";
import { FakeGitHub } from "../../helpers/FakeGitHub";

/**
 * `agent_started_at`: the first work claim of an item starts it; nothing that follows (a
 * reviewer's claim, a release, a re-claim, a hand-over, a completion) moves or clears it, so
 * claim-to-close time survives the review loop that clears `agent_claimed_at`.
 */

const PROJECT = "P1";
const STARTED = "agent_started_at";
const CLAIMED_AT = "agent_claimed_at";
const T0 = "2026-12-10T09:00:00.000Z";
const T1 = "2026-12-10T12:00:00.000Z";
const instantly = async (): Promise<void> => {};

function agent(id: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    name: `agent-${id}`,
    role: "engineer",
    runtime: "claude-code",
    capabilities: ["typescript"],
    status: "idle",
    registeredAt: "2026-01-01T00:00:00Z",
    lastHeartbeat: T0,
    ...overrides,
  };
}

function world(agents: Agent[], issues: BoardIssueSeed[]) {
  const github = new FakeGitHub();
  github.seedRegistry(agents);
  const board = new BoardFake();
  for (const seed of issues) board.addIssue(seed);
  const factory = board.factory(github);
  vi.mocked(factory.getOctokit).mockReturnValue({
    rest: {
      ...github.rest,
      issues: {
        ...github.rest.issues,
        update: vi.fn(async () => ({ data: {} })),
        get: vi.fn(async () => ({ data: { state: "open" } })),
      },
    },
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
        const policy = defaultOpsPolicyDocument(new Date(T0));
        return { ...policy, workLoop: { ...policy.workLoop, requireLinkedPr: false } };
      },
    }
  );
  return { board, service };
}

const fresh = (n: number): BoardIssueSeed => ({
  number: n,
  items: [{ id: `item-${n}`, projectId: PROJECT }],
});

describe("agent_started_at", () => {
  beforeEach(() => {
    clearItemHeartbeatTargets();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(T0));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is written by the first work claim, with the claim time", async () => {
    const w = world([agent("a")], [fresh(1)]);

    const taken = await w.service.checkoutTask("a", { projectId: PROJECT });

    expect(taken.success).toBe(true);
    expect(w.board.field("item-1", STARTED)).toBe(T0);
    expect(w.board.field("item-1", CLAIMED_AT)).toBe(T0);
  });

  it("is kept by a re-claim after a release: the claim time moves, the start does not", async () => {
    const w = world([agent("a"), agent("b")], [fresh(1)]);
    await w.service.checkoutTask("a", { projectId: PROJECT });
    await w.service.releaseTask("a", "1", "giving up");
    vi.setSystemTime(new Date(T1));

    const retaken = await w.service.checkoutTask("b", { projectId: PROJECT });

    expect(retaken.success).toBe(true);
    expect(w.board.field("item-1", CLAIMED_AT)).toBe(T1);
    expect(w.board.field("item-1", STARTED)).toBe(T0);
    expect(w.board.writes.filter((x) => x.field === STARTED)).toHaveLength(1);
  });

  it("is not written by a reviewer's claim", async () => {
    const w = world(
      [agent("w", { status: "needs_review", currentTaskId: "5" }), agent("r")],
      [
        {
          number: 5,
          items: [{ id: "item-5", projectId: PROJECT, fields: { agent_status: "review" } }],
        },
      ]
    );

    const taken = await w.service.checkoutTask("r", { projectId: PROJECT, reviewQueue: true });

    expect(taken.success).toBe(true);
    expect(w.board.field("item-5", "agent_claimed_by")).toBe("r");
    expect(w.board.field("item-5", STARTED)).toBeUndefined();
  });

  it("survives the claim being cleared by a hand-over and by a completion", async () => {
    const w = world([agent("a"), agent("b")], [fresh(1), fresh(2)]);
    await w.service.checkoutTask("a", { projectId: PROJECT, issueNumber: 1 });
    await w.service.checkoutTask("b", { projectId: PROJECT, issueNumber: 2 });
    vi.setSystemTime(new Date(T1));

    expect((await w.service.submitForReview("a", "1", "ready")).success).toBe(true);
    expect(
      (await w.service.completeTask("b", "2", "done", { reviewedByMerge: true })).success
    ).toBe(true);

    // Hand-over: claimed-at becomes the review-wait clock, started-at is untouched.
    expect(w.board.field("item-1", "agent_claimed_by")).toBeUndefined();
    expect(w.board.field("item-1", CLAIMED_AT)).toBe(T1);
    expect(w.board.field("item-1", STARTED)).toBe(T0);
    // Completion: claim fields cleared, started-at kept.
    expect(w.board.field("item-2", CLAIMED_AT)).toBeUndefined();
    expect(w.board.field("item-2", STARTED)).toBe(T0);
    expect(w.board.writes.filter((x) => x.field === STARTED && x.value === null)).toEqual([]);
  });

  it("is kept when a withdrawn submission is claimed again by its author", async () => {
    const w = world([agent("a")], [fresh(1)]);
    await w.service.checkoutTask("a", { projectId: PROJECT });
    expect((await w.service.submitForReview("a", "1", "ready")).success).toBe(true);
    vi.setSystemTime(new Date(T1));

    const withdrawn = await w.service.withdrawSubmission("1", "a");

    expect(withdrawn.success).toBe(true);
    expect(w.board.field("item-1", "agent_claimed_by")).toBe("a");
    expect(w.board.field("item-1", CLAIMED_AT)).toBe(T1);
    expect(w.board.field("item-1", STARTED)).toBe(T0);
  });
});
