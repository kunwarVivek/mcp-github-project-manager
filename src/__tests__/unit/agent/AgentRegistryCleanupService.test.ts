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
