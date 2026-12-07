import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../../../domain/agent-orchestration-types";
import { AgentStore } from "../../../infrastructure/agent/AgentStore";
import { clearItemHeartbeatTargets } from "../../../infrastructure/agent/ItemHeartbeatStore";
import type { AgentContextService } from "../../../services/agent/AgentContextService";
import type { AgentFieldProvisioner } from "../../../services/agent/AgentFieldProvisioner";
import { TaskCheckoutService } from "../../../services/agent/TaskCheckoutService";
import { BoardFake } from "../../helpers/BoardFake";
import { FakeGitHub } from "../../helpers/FakeGitHub";

const PROJECT = "P1";
const instantly = async (): Promise<void> => {};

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

function world() {
  const github = new FakeGitHub();
  github.seedRegistry([worker("a")]);
  const board = new BoardFake();
  for (const n of [1, 2, 3]) {
    board.addIssue({ number: n, items: [{ id: `item-${n}`, projectId: PROJECT }] });
  }
  const factory = board.factory(github);
  const store = new AgentStore(factory, { sleep: instantly });
  const service = new TaskCheckoutService(
    factory,
    store,
    { getTaskContext: vi.fn(async () => undefined) } as unknown as AgentContextService,
    undefined,
    undefined,
    undefined,
    { ensure: vi.fn(async () => undefined) } as unknown as AgentFieldProvisioner
  );
  /** Every GitHub request the worker loop paid for so far. */
  const roundTrips = () =>
    board.graphql.mock.calls.length +
    github.contentReads +
    github.contentWrites.length +
    github.commentPageRequests.length;
  return { github, board, service, roundTrips };
}

/**
 * The worker loop (claim, beat, release) measured live at 12-16 s, 2.4 s and 9 s,
 * almost all of it sequential GitHub round trips. These budgets are the count the
 * loop is allowed to pay; they were 18 / 5 / 13 before the board writes were batched,
 * the registry read once and the field ids cached.
 */
describe("worker loop GitHub round trips", () => {
  beforeEach(() => {
    clearItemHeartbeatTargets();
  });

  it("claims a task in at most 11 requests, writing the board in one", async () => {
    const w = world();

    const result = await w.service.checkoutTask("a", { projectId: PROJECT });

    expect(result.success).toBe(true);
    expect(w.roundTrips()).toBeLessThanOrEqual(11);
    expect(w.board.batches).toHaveLength(1);
    expect(w.board.field("item-1", "agent_claimed_by")).toBe("a");
    expect(w.board.field("item-1", "agent_status")).toBe("in_progress");
  });

  it("beats once on the board with no item or field read after a claim", async () => {
    const w = world();
    await w.service.checkoutTask("a", { projectId: PROJECT });
    const before = w.roundTrips();
    const readsBefore = w.board.graphql.mock.calls.length;

    const beat = await w.service.processHeartbeat({
      agentId: "a",
      taskId: "1",
      status: "working",
      progress: 10,
      timestamp: new Date().toISOString(),
    });

    expect(beat.success).toBe(true);
    // One registry read plus one board write; nothing else.
    expect(w.roundTrips() - before).toBeLessThanOrEqual(2);
    expect(w.board.graphql.mock.calls.length - readsBefore).toBe(1);
    expect(w.board.field("item-1", "agent_progress")).toBe("10");
  });

  it("releases a task in at most 8 requests, clearing the board in one", async () => {
    const w = world();
    await w.service.checkoutTask("a", { projectId: PROJECT });
    const before = w.roundTrips();
    const batchesBefore = w.board.batches.length;

    const released = await w.service.releaseTask("a", "1", "switching");

    expect(released.success).toBe(true);
    expect(released.projectId).toBe(PROJECT);
    expect(w.roundTrips() - before).toBeLessThanOrEqual(8);
    expect(w.board.batches.length - batchesBefore).toBe(1);
    expect(w.board.field("item-1", "agent_claimed_by")).toBeUndefined();
    expect(w.board.field("item-1", "agent_status")).toBe("unclaimed");
  });

  it("a heartbeat that changes nothing the registry stores costs no registry write", async () => {
    const w = world();
    await w.service.checkoutTask("a", { projectId: PROJECT });
    const writesBefore = w.github.contentWrites.length;

    await w.service.processHeartbeat({
      agentId: "a",
      taskId: "1",
      status: "working",
      timestamp: new Date().toISOString(),
    });

    expect(w.github.contentWrites.length).toBe(writesBefore);
  });
});
