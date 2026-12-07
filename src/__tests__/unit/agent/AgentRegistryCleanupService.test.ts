import { describe, expect, it } from "vitest";
import type { Agent } from "../../../domain/agent-orchestration-types";
import { AgentRegistryCleanupService } from "../../../services/agent/AgentRegistryCleanupService";

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

function agent(id: string, over: Partial<Agent> = {}): Agent {
  return {
    id,
    name: `name-${id}`,
    role: "engineer",
    runtime: "claude-code",
    capabilities: [],
    status: "idle",
    registeredAt: minutesAgo(600),
    lastHeartbeat: minutesAgo(120),
    ...over,
  };
}

/** Registry stand-in with the real store's cascade: removing a parent removes its subtree. */
function fakeStore(initial: Agent[]) {
  const agents = new Map(initial.map((a) => [a.id, a]));
  return {
    agents,
    listAgents: async () => [...agents.values()],
    getAgent: async (id: string) => agents.get(id),
    removeAgentCascade: async (id: string) => {
      const doomed = new Set([id]);
      for (let grew = true; grew; ) {
        grew = false;
        for (const a of agents.values()) {
          if (a.parentAgentId && doomed.has(a.parentAgentId) && !doomed.has(a.id)) {
            doomed.add(a.id);
            grew = true;
          }
        }
      }
      let n = 0;
      for (const d of doomed) if (agents.delete(d)) n++;
      return n;
    },
  };
}

describe("AgentRegistryCleanupService: leaked Copilot agents", () => {
  const fresh = { lastHeartbeat: undefined, registeredAt: new Date().toISOString() };
  const states =
    (closed: number[], open: number[] = []) =>
    async () =>
      new Map<number, "open" | "closed">([
        ...closed.map((n) => [n, "closed"] as const),
        ...open.map((n) => [n, "open"] as const),
      ]);

  it("removes copilot-<n> agents whose issue is closed, even though they never heartbeat", async () => {
    const store = fakeStore([
      agent("copilot-42", fresh),
      agent("copilot-43", fresh),
      agent("copilot-pr-7", fresh),
    ]);

    const result = await new AgentRegistryCleanupService(store, states([42], [43])).cleanup({
      staleAfterMinutes: 30,
    });

    expect(result.removed.map((r) => r.id)).toEqual(["copilot-42"]);
    expect([...store.agents.keys()].sort()).toEqual(["copilot-43", "copilot-pr-7"]);
  });

  it("keeps a copilot agent that still holds a claim on the closed issue", async () => {
    const store = fakeStore([agent("copilot-42", { ...fresh, currentTaskId: "42" })]);

    const result = await new AgentRegistryCleanupService(store, states([42])).cleanup({});

    expect(store.agents.has("copilot-42")).toBe(true);
    expect(result.skipped).toEqual([expect.objectContaining({ reason: "holds_claim" })]);
  });

  it("a dry run lists the leaked agent and removes nothing", async () => {
    const store = fakeStore([agent("copilot-42", fresh)]);

    const result = await new AgentRegistryCleanupService(store, states([42])).cleanup({
      dryRun: true,
    });

    expect(result.wouldRemove).toBe(1);
    expect(store.agents.has("copilot-42")).toBe(true);
  });
});

describe("AgentRegistryCleanupService", () => {
  it("never removes an agent that still holds a claim, whatever its status", async () => {
    const store = fakeStore([
      agent("blocked-holder", { status: "blocked", currentTaskId: "42" }),
      agent("dead"),
    ]);

    const result = await new AgentRegistryCleanupService(store).cleanup({ staleAfterMinutes: 30 });

    expect([...store.agents.keys()]).toEqual(["blocked-holder"]);
    expect(result.removed.map((r) => r.id)).toEqual(["dead"]);
    expect(result.skipped).toEqual([
      expect.objectContaining({ id: "blocked-holder", reason: "holds_claim" }),
    ]);
  });

  it("keeps a budget-exhausted agent so re-registering cannot reset its budget", async () => {
    const store = fakeStore([agent("spent", { status: "budget_exhausted" })]);

    const result = await new AgentRegistryCleanupService(store).cleanup({ staleAfterMinutes: 30 });

    expect(store.agents.has("spent")).toBe(true);
    expect(result.skipped[0].reason).toBe("budget_exhausted");
  });

  it("removes a dead parent together with its dead subagents, like deregister", async () => {
    const store = fakeStore([agent("parent"), agent("child", { parentAgentId: "parent" })]);

    const result = await new AgentRegistryCleanupService(store).cleanup({ staleAfterMinutes: 30 });

    expect(store.agents.size).toBe(0);
    expect(result.cleaned).toBe(2);
    expect(result.removed).toEqual([
      expect.objectContaining({ id: "parent", removedDescendants: ["child"] }),
    ]);
  });

  it("keeps a stale parent whose subagent is alive or holds a claim", async () => {
    const store = fakeStore([
      agent("p1"),
      agent("live-child", { parentAgentId: "p1", lastHeartbeat: minutesAgo(1) }),
      agent("p2"),
      agent("claiming-child", { parentAgentId: "p2", currentTaskId: "7" }),
    ]);

    const result = await new AgentRegistryCleanupService(store).cleanup({ staleAfterMinutes: 30 });

    expect(store.agents.size).toBe(4);
    expect(result.skipped.map((s) => [s.id, s.reason])).toEqual(
      expect.arrayContaining([
        ["p1", "descendant_active"],
        ["p2", "descendant_holds_claim"],
      ])
    );
  });

  it("dry run reports who would go and changes nothing", async () => {
    const store = fakeStore([agent("dead"), agent("fresh", { lastHeartbeat: minutesAgo(1) })]);

    const result = await new AgentRegistryCleanupService(store).cleanup({
      staleAfterMinutes: 30,
      dryRun: true,
    });

    expect(store.agents.size).toBe(2);
    expect(result.dryRun).toBe(true);
    expect(result.cleaned).toBe(0);
    expect(result.wouldRemove).toBe(1);
    expect(result.removed.map((r) => r.id)).toEqual(["dead"]);
  });

  it("uses the shared stale window, not a private longer one", async () => {
    const store = fakeStore([agent("forty-min", { lastHeartbeat: minutesAgo(40) })]);

    const result = await new AgentRegistryCleanupService(store).cleanup();

    expect(result.cleaned).toBe(1);
  });
});
