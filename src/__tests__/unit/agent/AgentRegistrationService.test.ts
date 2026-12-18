import { describe, expect, it, vi } from "vitest";
import {
  type Agent,
  DEFAULT_AGENT_BUDGET_TOKENS,
  MAX_AGENT_CHILDREN,
  MAX_AGENT_HIERARCHY_DEPTH,
} from "../../../domain/agent-orchestration-types";
import { runAsCaller } from "../../../infrastructure/mcp/caller-context";
import { AgentRegistrationService } from "../../../services/agent/AgentRegistrationService";
import { InMemoryAgentStore } from "../../helpers/InMemoryAgentStore";

const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
  id,
  name: id,
  role: "engineer",
  runtime: "claude-code",
  capabilities: [],
  status: "idle",
  registeredAt: "2026-12-07T00:00:00Z",
  ...over,
});

/** A store whose removal cascades to subagents, like the real registry. */
function cascadingStore(agents: Agent[]) {
  const store = new InMemoryAgentStore(agents);
  return Object.assign(store, {
    removeAgentCascade: async (id: string) => {
      const doomed = new Set([id]);
      for (let grew = true; grew; ) {
        grew = false;
        for (const a of store.agents.values()) {
          if (a.parentAgentId && doomed.has(a.parentAgentId) && !doomed.has(a.id)) {
            doomed.add(a.id);
            grew = true;
          }
        }
      }
      for (const removed of doomed) store.agents.delete(removed);
      return doomed.size;
    },
  });
}

const input = (over = {}) => ({
  name: "worker",
  role: "engineer" as const,
  runtime: "claude-code" as const,
  capabilities: [],
  ...over,
});

const exhausted = {
  totalTokens: 100,
  meteredTokens: 0,
  reportedTokens: 100,
  usedTokens: 100,
  warningFraction: 0.8,
  hardStop: true,
};

describe("AgentRegistrationService.register", () => {
  it("a subagent starts on its parent's task", async () => {
    const store = cascadingStore([
      agent("boss", { status: "working", currentTaskId: "42", currentTaskTitle: "Add login" }),
    ]);

    const result = await new AgentRegistrationService(store).register(
      input({ parentAgentId: "boss" })
    );

    expect(result.ok).toBe(true);
    if (result.ok)
      expect(result.agent).toMatchObject({ currentTaskId: "42", parentAgentId: "boss" });
  });

  it("refuses nesting past the depth limit and fan-out past the child limit, creating nothing", async () => {
    let chain: Agent[] = [agent("l0")];
    for (let i = 1; i < MAX_AGENT_HIERARCHY_DEPTH; i++) {
      chain = [...chain, agent(`l${i}`, { parentAgentId: `l${i - 1}` })];
    }
    const deep = cascadingStore(chain);
    const tooDeep = await new AgentRegistrationService(deep).register(
      input({ parentAgentId: chain[chain.length - 1].id })
    );
    expect(tooDeep).toMatchObject({ ok: false, code: "HIERARCHY_TOO_DEEP" });
    expect(deep.agents.size).toBe(chain.length);

    const kids = Array.from({ length: MAX_AGENT_CHILDREN }, (_, i) =>
      agent(`k${i}`, { parentAgentId: "boss" })
    );
    const wide = cascadingStore([agent("boss"), ...kids]);
    const tooMany = await new AgentRegistrationService(wide).register(
      input({ parentAgentId: "boss" })
    );
    expect(tooMany).toMatchObject({ ok: false, code: "TOO_MANY_SUBAGENTS" });
    expect(wide.agents.size).toBe(kids.length + 1);
  });
});

describe("AgentRegistrationService.deregister", () => {
  it("never removes a root that still holds a task claim, and says which agent blocks it", async () => {
    const store = cascadingStore([
      agent("boss", { status: "working", currentTaskId: "42" }),
      agent("kid", { parentAgentId: "boss", currentTaskId: "42" }),
    ]);

    const result = await new AgentRegistrationService(store).deregister("boss");

    expect(result).toMatchObject({
      ok: false,
      code: "AGENT_HOLDS_CLAIM",
      blockers: [{ agentId: "boss", reason: "holds_claim" }],
    });
    expect(store.agents.size).toBe(2);
  });

  it("never removes a root with an exhausted budget: a re-registration would start with a fresh one", async () => {
    const store = cascadingStore([
      agent("spent", { status: "budget_exhausted", budget: exhausted }),
    ]);

    const result = await new AgentRegistrationService(store).deregister("spent");

    expect(result).toMatchObject({ ok: false, code: "BUDGET_EXHAUSTED" });
    expect(store.agents.has("spent")).toBe(true);
  });

  it("deregister is refused DEBITS_UNSETTLED while the root has an unpaid debit, and succeeds once it settles", async () => {
    const store = cascadingStore([agent("boss"), agent("kid", { parentAgentId: "boss" })]);
    const owed = {
      id: "d1",
      agentId: "kid",
      budgetOwnerId: "boss",
      tokens: 500,
      error: "down",
      recordedAt: "2026-12-07T00:00:00Z",
      attempts: 2,
    };
    const settleUnpaidDebits = vi
      .fn()
      .mockResolvedValueOnce({ settledTokens: 0, outstanding: [owed] })
      .mockResolvedValueOnce({ settledTokens: 500, outstanding: [] });
    const service = new AgentRegistrationService(
      store,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { settleUnpaidDebits, owedDebits: vi.fn() }
    );

    const refused = await service.deregister("boss");
    expect(refused).toMatchObject({
      ok: false,
      code: "DEBITS_UNSETTLED",
      blockers: [{ agentId: "kid", reason: "unpaid_debits" }],
    });
    expect(store.agents.size).toBe(2);

    expect(await service.deregister("boss")).toMatchObject({ ok: true });
    expect(settleUnpaidDebits).toHaveBeenCalledWith("boss");
    expect(store.agents.size).toBe(0);
  });

  const owedByKid = {
    id: "d1",
    agentId: "kid",
    budgetOwnerId: "boss",
    tokens: 500,
    error: "down",
    recordedAt: "2026-12-07T00:00:00Z",
    attempts: 2,
  };
  const withDebits = (
    store: ReturnType<typeof cascadingStore>,
    debits: ConstructorParameters<typeof AgentRegistrationService>[8]
  ) =>
    new AgentRegistrationService(
      store,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      debits
    );

  it("deregistering a subagent settles its root's debits and is refused while the subagent's stay unpaid", async () => {
    const store = cascadingStore([agent("boss"), agent("kid", { parentAgentId: "boss" })]);
    const settleUnpaidDebits = vi
      .fn()
      .mockResolvedValue({ settledTokens: 0, outstanding: [owedByKid] });
    const service = withDebits(store, { settleUnpaidDebits, owedDebits: vi.fn() });

    const result = await service.deregister("kid");

    expect(settleUnpaidDebits).toHaveBeenCalledWith("boss");
    expect(result).toMatchObject({
      ok: false,
      code: "DEBITS_UNSETTLED",
      blockers: [{ agentId: "kid", reason: "unpaid_debits" }],
    });
    expect(store.agents.has("kid")).toBe(true);
  });

  it("deregister dryRun only inspects debits: it never settles (writes) and reports the blocker", async () => {
    const store = cascadingStore([agent("boss"), agent("kid", { parentAgentId: "boss" })]);
    const settleUnpaidDebits = vi.fn();
    const owedDebits = vi.fn().mockResolvedValue([owedByKid]);
    const service = withDebits(store, { settleUnpaidDebits, owedDebits });

    const result = await service.deregister("boss", { dryRun: true });

    expect(settleUnpaidDebits).not.toHaveBeenCalled();
    expect(owedDebits).toHaveBeenCalledWith("boss");
    expect(result).toMatchObject({
      ok: false,
      code: "DEBITS_UNSETTLED",
      blockers: [{ agentId: "kid", reason: "unpaid_debits" }],
    });
  });

  it("removes a subagent even while it holds its parent's task, leaving the parent's claim alone", async () => {
    const store = cascadingStore([
      agent("boss", { status: "working", currentTaskId: "42" }),
      agent("kid", { parentAgentId: "boss", currentTaskId: "42" }),
    ]);

    const result = await new AgentRegistrationService(store).deregister("kid");

    expect(result).toMatchObject({ ok: true, removed: ["kid"] });
    expect([...store.agents.keys()]).toEqual(["boss"]);
  });

  it("a dry run lists the records that would go (the subtree) and writes nothing", async () => {
    const store = cascadingStore([
      agent("boss"),
      agent("kid", { parentAgentId: "boss" }),
      agent("other"),
    ]);

    const preview = await new AgentRegistrationService(store).deregister("boss", { dryRun: true });
    expect(preview).toMatchObject({ ok: true, dryRun: true, removed: ["boss", "kid"] });
    expect(store.agents.size).toBe(3);

    const done = await new AgentRegistrationService(store).deregister("boss");
    expect(done).toMatchObject({ ok: true, dryRun: false });
    expect([...store.agents.keys()]).toEqual(["other"]);
  });

  it("an unknown agent is AGENT_NOT_FOUND", async () => {
    const result = await new AgentRegistrationService(cascadingStore([])).deregister("ghost");
    expect(result).toMatchObject({ ok: false, code: "AGENT_NOT_FOUND" });
  });
});

describe("AgentRegistrationService budgetTokens (AG-08)", () => {
  const withCaller = <T>(principal: string | undefined, fn: () => Promise<T>) =>
    principal === undefined ? fn() : runAsCaller(principal, fn);
  const service = (store: ReturnType<typeof cascadingStore>) =>
    new AgentRegistrationService(
      store,
      undefined,
      undefined,
      undefined,
      undefined,
      () => 1_000,
      () => ["boss"]
    );

  it("caps what a remote worker may grant a new identity", async () => {
    const result = await withCaller("worker", () =>
      service(cascadingStore([])).register(input({ budgetTokens: 9_000_000 }))
    );

    expect(result.ok && result.agent.budget?.totalTokens).toBe(1_000);
  });

  it("a remote worker that omits budgetTokens is capped too: the record always carries an explicit budget", async () => {
    const result = await withCaller("worker", () => service(cascadingStore([])).register(input()));

    expect(result.ok && result.agent.budget).toMatchObject({ totalTokens: 1_000, hardStop: true });
  });

  it("an orchestrator or stdio caller that omits budgetTokens gets the standard budget, explicitly", async () => {
    const boss = await withCaller("boss", () => service(cascadingStore([])).register(input()));
    const stdio = await withCaller(undefined, () => service(cascadingStore([])).register(input()));

    expect(boss.ok && boss.agent.budget?.totalTokens).toBe(DEFAULT_AGENT_BUDGET_TOKENS);
    expect(stdio.ok && stdio.agent.budget?.totalTokens).toBe(DEFAULT_AGENT_BUDGET_TOKENS);
  });

  it("leaves orchestrators and stdio uncapped", async () => {
    const boss = await withCaller("boss", () =>
      service(cascadingStore([])).register(input({ budgetTokens: 9_000_000 }))
    );
    const stdio = await withCaller(undefined, () =>
      service(cascadingStore([])).register(input({ budgetTokens: 9_000_000 }))
    );

    expect(boss.ok && boss.agent.budget?.totalTokens).toBe(9_000_000);
    expect(stdio.ok && stdio.agent.budget?.totalTokens).toBe(9_000_000);
  });

  it("re-registering keeps the spent budget: budgetTokens never applies to an existing identity", async () => {
    const store = cascadingStore([]);
    const first = await withCaller(undefined, () =>
      service(store).register(input({ budgetTokens: 100 }))
    );
    if (!first.ok) throw new Error("register failed");
    store.agents.set(first.agent.id, {
      ...first.agent,
      budget: { ...exhausted, totalTokens: 100 },
      status: "budget_exhausted",
    });

    const again = await withCaller(undefined, () =>
      service(store).register(input({ budgetTokens: 9_000_000 }))
    );

    expect(again.ok && again.agent.id).toBe(first.agent.id);
    expect(again.ok && again.agent.budget).toMatchObject({ totalTokens: 100, usedTokens: 100 });
  });
});
