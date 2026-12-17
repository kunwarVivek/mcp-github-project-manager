import { describe, expect, it, vi } from "vitest";
import type { Agent } from "../../../domain/agent-orchestration-types";
import type { AgentStore } from "../../../infrastructure/agent/AgentStore";
import { runAsCaller } from "../../../infrastructure/mcp/caller-context";
import {
  AgentRegistrationService,
  type RegisterAgentInput,
} from "../../../services/agent/AgentRegistrationService";
import { InMemoryAgentStore } from "../../helpers/InMemoryAgentStore";

const T0 = new Date("2026-12-07T12:00:00Z");
const minutesAfter = (m: number): Date => new Date(T0.getTime() + m * 60_000);

const input: RegisterAgentInput = {
  name: "Coder One",
  role: "engineer",
  runtime: "claude-code",
  capabilities: ["typescript"],
  budgetTokens: 1000,
};

function processOf(store: InMemoryAgentStore, instanceId: string, at: Date = T0) {
  return new AgentRegistrationService(
    store as unknown as AgentStore,
    () => at,
    undefined,
    undefined,
    instanceId
  );
}

describe("AgentRegistrationService: stable identity", () => {
  it("a restart of the same process identity resumes the record: one agent, budget and claim intact", async () => {
    const store = new InMemoryAgentStore();
    const first = await processOf(store, "proc-a").register(input);
    if (!first.ok) throw new Error("register failed");
    await store.updateAgent(first.agent.id, (a) => ({
      ...a,
      status: "working",
      currentTaskId: "42",
      budget: a.budget && { ...a.budget, reportedTokens: 300, usedTokens: 300 },
    }));

    const again = await processOf(store, "proc-a").register({ ...input, budgetTokens: 5000 });

    expect(again).toMatchObject({ ok: true, resumed: true });
    if (!again.ok) return;
    expect(again.agent.id).toBe(first.agent.id);
    expect(again.agent).toMatchObject({ currentTaskId: "42", status: "working" });
    expect(again.agent.budget).toMatchObject({ totalTokens: 1000, usedTokens: 300 });
    expect(store.agents.size).toBe(1);
  });

  it("case and punctuation do not make a new agent, but a different owner does", async () => {
    const store = new InMemoryAgentStore();
    const service = processOf(store, "proc-a");
    const first = await service.register(input);
    const same = await service.register({ ...input, name: "coder-one" });
    const other = await service.register({ ...input, ownerLogin: "bob" });

    expect(same).toMatchObject({ ok: true, resumed: true });
    expect(first.ok && same.ok && first.agent.id === same.agent.id).toBe(true);
    expect(other).toMatchObject({ ok: true, resumed: false });
    expect(store.agents.size).toBe(2);
  });

  it("the remote principal is the owner when the caller names none", async () => {
    const store = new InMemoryAgentStore();
    const service = processOf(store, "proc-a");

    const alice = await runAsCaller("alice", () => service.register(input));
    const anonymous = await service.register(input);

    expect(alice).toMatchObject({ ok: true, resumed: false });
    expect(anonymous).toMatchObject({ ok: true, resumed: false });
    expect(store.agents.size).toBe(2);
  });

  it("a second live process is refused AGENT_KEY_IN_USE and the record is untouched", async () => {
    const store = new InMemoryAgentStore();
    const first = await processOf(store, "proc-a").register(input);
    if (!first.ok) throw new Error("register failed");

    const intruder = await processOf(store, "proc-b", minutesAfter(5)).register(input);

    expect(intruder).toMatchObject({ ok: false, code: "AGENT_KEY_IN_USE" });
    expect(store.agents.get(first.agent.id)?.instanceId).toBe("proc-a");
    expect(store.agents.size).toBe(1);
  });

  it("a board heartbeat keeps a working agent live even when its registry beat is old", async () => {
    const store = new InMemoryAgentStore();
    const first = await processOf(store, "proc-a").register(input);
    if (!first.ok) throw new Error("register failed");
    await store.updateAgent(first.agent.id, (a) => ({
      ...a,
      currentTaskId: "42",
      lastHeartbeat: T0.toISOString(),
    }));
    const heartbeats = {
      resolve: vi.fn(
        async (_registry: Agent[], subjects: Agent[]) =>
          new Map(
            subjects.map((s) => [
              s.id,
              { lastHeartbeat: minutesAfter(55).toISOString(), source: "project_item" as const },
            ])
          )
      ),
    };

    const intruder = await new AgentRegistrationService(
      store as unknown as AgentStore,
      () => minutesAfter(60),
      heartbeats,
      undefined,
      "proc-b"
    ).register(input);

    expect(intruder).toMatchObject({ ok: false, code: "AGENT_KEY_IN_USE" });
  });

  it("a registration that lost the create race to another process resumes its record (refused while it is live)", async () => {
    const store = new InMemoryAgentStore();
    const winner = await processOf(store, "proc-b").register(input);
    if (!winner.ok) throw new Error("register failed");
    await store.updateAgent(winner.agent.id, (a) => ({ ...a, lastHeartbeat: T0.toISOString() }));
    // The loser looked the registry up before the winner created the record.
    store.listAgents.mockResolvedValueOnce([]);

    const loser = await processOf(store, "proc-a").register(input);

    expect(loser).toMatchObject({ ok: false, code: "AGENT_KEY_IN_USE" });
    expect(store.agents.size).toBe(1);
  });

  it("a takeover loses to a process that took the identity since the stale record was read", async () => {
    const store = new InMemoryAgentStore();
    const first = await processOf(store, "proc-a").register(input);
    if (!first.ok) throw new Error("register failed");
    await store.updateAgent(first.agent.id, (a) => ({ ...a, lastHeartbeat: T0.toISOString() }));
    const later = minutesAfter(90);
    const update = store.updateAgent.getMockImplementation();
    if (!update) throw new Error("updateAgent has no implementation");
    store.updateAgent.mockImplementationOnce(async (id, mutator) => {
      // proc-c takes the identity between proc-b's read and its commit.
      store.agents.set(id, {
        ...(store.agents.get(id) as Agent),
        instanceId: "proc-c",
        lastHeartbeat: later.toISOString(),
      });
      return update(id, mutator);
    });

    const taken = await processOf(store, "proc-b", later).register(input);

    expect(taken).toMatchObject({ ok: false, code: "AGENT_KEY_IN_USE" });
    expect(store.agents.get(first.agent.id)?.instanceId).toBe("proc-c");
  });

  it("a record gone stale is taken over: same agent, new process, claim kept and not instantly reclaimable", async () => {
    const store = new InMemoryAgentStore();
    const first = await processOf(store, "proc-a").register(input);
    if (!first.ok) throw new Error("register failed");
    await store.updateAgent(first.agent.id, (a) => ({
      ...a,
      status: "working",
      currentTaskId: "42",
      lastHeartbeat: T0.toISOString(),
    }));
    const later = minutesAfter(90);

    const taken = await processOf(store, "proc-b", later).register(input);

    expect(taken).toMatchObject({ ok: true, resumed: true });
    expect(store.agents.size).toBe(1);
    expect(store.agents.get(first.agent.id)).toMatchObject({
      instanceId: "proc-b",
      currentTaskId: "42",
      lastHeartbeat: later.toISOString(),
    });
    expect(store.agents.get(first.agent.id)?.budget?.totalTokens).toBe(1000);
  });

  it("subagents are scoped to their parent: the same name under two parents is two agents", async () => {
    const store = new InMemoryAgentStore();
    const service = processOf(store, "proc-a");
    const a = await service.register({ ...input, name: "boss-a", budgetTokens: undefined });
    const b = await service.register({ ...input, name: "boss-b", budgetTokens: undefined });
    if (!a.ok || !b.ok) throw new Error("register failed");

    const kidA = await service.register({ ...input, name: "helper", parentAgentId: a.agent.id });
    const kidB = await service.register({ ...input, name: "helper", parentAgentId: b.agent.id });
    const kidAgain = await service.register({
      ...input,
      name: "helper",
      parentAgentId: a.agent.id,
    });

    expect(kidA.ok && kidB.ok && kidA.agent.id !== kidB.agent.id).toBe(true);
    expect(kidAgain).toMatchObject({ ok: true, resumed: true });
    expect(store.agents.size).toBe(4);
  });

  it("concurrent registrations of one identity create one record", async () => {
    const store = new InMemoryAgentStore();
    const service = processOf(store, "proc-a");

    const results = await Promise.all([service.register(input), service.register(input)]);

    expect(store.agents.size).toBe(1);
    expect(results.filter((r) => r.ok && r.resumed)).toHaveLength(1);
  });
});
