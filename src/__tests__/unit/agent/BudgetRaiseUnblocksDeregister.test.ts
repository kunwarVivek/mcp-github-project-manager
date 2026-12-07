import { describe, expect, it } from "vitest";
import type { Agent } from "../../../domain/agent-orchestration-types";
import type { AgentStore } from "../../../infrastructure/agent/AgentStore";
import { AgentBudgetService } from "../../../services/agent/AgentBudgetService";
import { AgentRegistrationService } from "../../../services/agent/AgentRegistrationService";
import { UnpaidDebitLedger } from "../../../services/agent/UnpaidDebitLedger";
import { InMemoryAgentStore } from "../../helpers/InMemoryAgentStore";

const worker = (over: Partial<Agent> = {}): Agent => ({
  id: "w1",
  name: "w1",
  role: "engineer",
  runtime: "claude-code",
  capabilities: [],
  status: "idle",
  registeredAt: "2026-12-07T00:00:00Z",
  budget: {
    totalTokens: 1000,
    meteredTokens: 0,
    reportedTokens: 0,
    usedTokens: 0,
    warningFraction: 0.8,
    hardStop: true,
  },
  ...over,
});

function fleet(agent: Agent) {
  const store = Object.assign(new InMemoryAgentStore([agent]), {
    removeAgentCascade: async (id: string) => (store.agents.delete(id) ? 1 : 0),
  });
  return {
    store,
    budget: new AgentBudgetService(store as unknown as AgentStore, new UnpaidDebitLedger()),
    registry: new AgentRegistrationService(store),
  };
}

describe("raising an exhausted budget", () => {
  it("lets the agent be deregistered, as the BUDGET_EXHAUSTED refusal promises", async () => {
    const { budget, registry, store } = fleet(worker());
    await budget.recordReportedUsage("w1", 1000);
    expect(store.agents.get("w1")?.status).toBe("budget_exhausted");
    expect((await registry.deregister("w1")).ok).toBe(false);

    await budget.setBudget("w1", 1_000_000);

    expect(store.agents.get("w1")?.status).toBe("idle");
    expect((await registry.deregister("w1")).ok).toBe(true);
  });

  it("keeps the agent refused when the new budget is still at or below its usage", async () => {
    const { budget, registry, store } = fleet(worker());
    await budget.recordReportedUsage("w1", 1000);

    await budget.setBudget("w1", 400);

    expect(store.agents.get("w1")?.status).toBe("budget_exhausted");
    const result = await registry.deregister("w1");
    expect(result).toMatchObject({ ok: false, code: "BUDGET_EXHAUSTED" });
  });

  it("returns an agent that still holds a task to working, not idle", async () => {
    const { budget, store } = fleet(worker({ status: "working", currentTaskId: "42" }));
    await budget.recordReportedUsage("w1", 1000);

    await budget.setBudget("w1", 5000);

    expect(store.agents.get("w1")?.status).toBe("working");
  });

  it("clears the exhausted status when the hard stop is switched off", async () => {
    const { budget, store } = fleet(worker());
    await budget.recordReportedUsage("w1", 1000);

    await budget.setBudget("w1", 1000, undefined, undefined, false);

    expect(store.agents.get("w1")?.status).toBe("idle");
  });
});

describe("setting the budget of a subagent", () => {
  it("raises the root's budget, which is the one the subagent spends from and reads back", async () => {
    const root = worker({ id: "root", name: "root" });
    const child = worker({ id: "kid", name: "kid", parentAgentId: "root", budget: undefined });
    const store = new InMemoryAgentStore([root, child]);
    const budget = new AgentBudgetService(store as unknown as AgentStore, new UnpaidDebitLedger());

    const status = await budget.setBudget("kid", 200_000);

    expect(status).toMatchObject({ agentId: "root", totalTokens: 200_000 });
    expect((await budget.getBudgetStatus("kid")).totalTokens).toBe(200_000);
    expect(store.agents.get("kid")?.budget).toBeUndefined();
  });
});
