import { describe, expect, it } from "vitest";
import type { Agent } from "../../../domain/agent-orchestration-types";
import type { AgentStore } from "../../../infrastructure/agent/AgentStore";
import { runAsCaller } from "../../../infrastructure/mcp/caller-context";
import {
  AgentBudgetService,
  AgentNotRegisteredError,
  PrincipalBudgetExhaustedError,
  SPEND_RESERVATION_TOKENS,
} from "../../../services/agent/AgentBudgetService";
import { AgentRegistrationService } from "../../../services/agent/AgentRegistrationService";
import { UnpaidDebitLedger } from "../../../services/agent/UnpaidDebitLedger";
import { InMemoryAgentStore } from "../../helpers/InMemoryAgentStore";

const CEILING = 400_000;

/** A root agent owned by `owner` that has spent `spent` of a 500k budget. */
function rootAgent(
  id: string,
  owner: string | undefined,
  spent: number,
  extra: Partial<Agent["budget"]> = {}
): Agent {
  return {
    id,
    name: id,
    role: "engineer",
    runtime: "claude-code",
    capabilities: [],
    status: "idle",
    registeredAt: "2026-01-01T00:00:00Z",
    agentKey: `${id}:claude-code:${owner ?? "local"}`,
    ...(owner !== undefined ? { ownerPrincipal: owner } : {}),
    budget: {
      totalTokens: 500_000,
      meteredTokens: spent,
      reportedTokens: 0,
      usedTokens: spent,
      warningFraction: 0.8,
      hardStop: true,
      ...extra,
    },
  };
}

function serviceFor(store: InMemoryAgentStore, orchestrators: string[] = [], ceiling = CEILING) {
  return new AgentBudgetService(
    store as unknown as AgentStore,
    new UnpaidDebitLedger(),
    undefined,
    () => ceiling,
    () => orchestrators
  );
}

describe("reserveSpend: per-principal token ceiling", () => {
  it("refuses an AI call when the principal's agents together reached the ceiling, though the caller has budget left", async () => {
    const store = new InMemoryAgentStore([
      rootAgent("a1", "p-sum", 300_000),
      rootAgent("a2", "p-sum", 100_000),
    ]);

    await expect(
      runAsCaller("p-sum", () => serviceFor(store).reserveSpend("a2"))
    ).rejects.toBeInstanceOf(PrincipalBudgetExhaustedError);
  });

  it("admits the call while the aggregate plus the call's hold fits", async () => {
    const store = new InMemoryAgentStore([
      rootAgent("a1", "p-fits", 100_000),
      rootAgent("a2", "p-fits", 100_000),
    ]);

    const reservation = await runAsCaller("p-fits", () => serviceFor(store).reserveSpend("a2"));
    reservation.release();
  });

  it("does not count another principal's agents", async () => {
    const store = new InMemoryAgentStore([
      rootAgent("a1", "p-other", 450_000),
      rootAgent("b1", "p-mine", 10_000),
    ]);

    const reservation = await runAsCaller("p-mine", () => serviceFor(store).reserveSpend("b1"));
    reservation.release();
  });

  it("a remote principal naming an unregistered agent is refused, not admitted uncharged", async () => {
    const store = new InMemoryAgentStore([rootAgent("a1", "p-ghost", 1_000)]);

    await expect(
      runAsCaller("p-ghost", () => serviceFor(store).reserveSpend("agent-ghost"))
    ).rejects.toBeInstanceOf(AgentNotRegisteredError);
    // stdio and orchestrators have no ceiling to enforce: the unknown agent stays a no-op.
    (await serviceFor(store).reserveSpend("agent-ghost")).release();
    (
      await runAsCaller("p-ghost", () => serviceFor(store, ["p-ghost"]).reserveSpend("agent-ghost"))
    ).release();
  });

  it("exempts orchestrator principals and the local stdio operator", async () => {
    const store = new InMemoryAgentStore([
      rootAgent("a1", "p-orch", 300_000),
      rootAgent("a2", "p-orch", 100_000),
      rootAgent("local-1", undefined, 450_000),
    ]);
    const exempt = serviceFor(store, ["p-orch"]);

    (await runAsCaller("p-orch", () => exempt.reserveSpend("a2"))).release();
    // stdio: no principal at all.
    (await serviceFor(store).reserveSpend("a2")).release();
  });

  it("holds the ceiling across agents: concurrent calls cannot jointly exceed what only some fit", async () => {
    // 10k spent; ceiling leaves 40k: two 20k holds fit, a third call does not.
    const store = new InMemoryAgentStore([
      rootAgent("a1", "p-race", 5_000),
      rootAgent("a2", "p-race", 5_000),
    ]);
    const service = serviceFor(store, [], 10_000 + 2 * SPEND_RESERVATION_TOKENS);

    const settled = await runAsCaller("p-race", () =>
      Promise.allSettled([
        service.reserveSpend("a1"),
        service.reserveSpend("a2"),
        service.reserveSpend("a1"),
        service.reserveSpend("a2"),
      ])
    );

    const admitted = settled.filter((s) => s.status === "fulfilled");
    const refused = settled.filter((s) => s.status === "rejected");
    expect(admitted).toHaveLength(2);
    expect(refused).toHaveLength(2);
    for (const s of refused) expect(s.reason).toBeInstanceOf(PrincipalBudgetExhaustedError);

    // A released hold frees its room for the next call.
    for (const s of admitted) s.value.release();
    (await runAsCaller("p-race", () => service.reserveSpend("a1"))).release();
  });

  it("deregister + register under a new name does not reset the principal's spend", async () => {
    const store = new InMemoryAgentStore();
    const registrations = new AgentRegistrationService(
      store as unknown as AgentStore,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => []
    );
    const register = (name: string) =>
      runAsCaller("p-reset", () =>
        registrations.register({ name, role: "engineer", runtime: "claude-code", capabilities: [] })
      );
    const first = await register("worker-1");
    if (!first.ok) throw new Error(first.message);
    await store.updateAgent(first.agent.id, (fresh) => ({
      ...fresh,
      budget: {
        totalTokens: 500_000,
        meteredTokens: 400_000,
        reportedTokens: 0,
        usedTokens: 400_000,
        warningFraction: 0.8,
        hardStop: true,
      },
    }));
    // Exhausting the principal's ceiling through the live record refuses worker-2 too.
    const service = serviceFor(store);
    const second = await register("worker-2");
    if (!second.ok) throw new Error(second.message);
    await expect(
      runAsCaller("p-reset", () => service.reserveSpend(second.agent.id))
    ).rejects.toBeInstanceOf(PrincipalBudgetExhaustedError);

    // Removing worker-1 does not free its spend: it is remembered with its owner.
    const removed = await runAsCaller("p-reset", () => registrations.deregister(first.agent.id));
    expect(removed.ok).toBe(true);
    await expect(
      runAsCaller("p-reset", () => service.reserveSpend(second.agent.id))
    ).rejects.toBeInstanceOf(PrincipalBudgetExhaustedError);

    // A third fresh identity is no escape either.
    const third = await register("worker-3");
    if (!third.ok) throw new Error(third.message);
    await expect(
      runAsCaller("p-reset", () => service.reserveSpend(third.agent.id))
    ).rejects.toBeInstanceOf(PrincipalBudgetExhaustedError);
  });

  it("counts a re-registered identity once: its remembered entry is its live record again", async () => {
    const store = new InMemoryAgentStore();
    const registrations = new AgentRegistrationService(
      store as unknown as AgentStore,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => []
    );
    const register = () =>
      runAsCaller("p-once", () =>
        registrations.register({
          name: "worker-1",
          role: "engineer",
          runtime: "claude-code",
          capabilities: [],
        })
      );
    const first = await register();
    if (!first.ok) throw new Error(first.message);
    await store.updateAgent(first.agent.id, (fresh) => ({
      ...fresh,
      budget: {
        totalTokens: 500_000,
        meteredTokens: 250_000,
        reportedTokens: 0,
        usedTokens: 250_000,
        warningFraction: 0.8,
        hardStop: true,
      },
    }));
    await runAsCaller("p-once", () => registrations.deregister(first.agent.id));
    const again = await register();
    if (!again.ok) throw new Error(again.message);
    expect(store.agents.get(again.agent.id)?.budget?.meteredTokens).toBe(250_000);

    // 250k live + 250k remembered would be 500k > 400k; counted once it is 250k: admitted.
    (await runAsCaller("p-once", () => serviceFor(store).reserveSpend(again.agent.id))).release();
  });

  it("does not count a remembered budget whose period has reset", async () => {
    const store = new InMemoryAgentStore([rootAgent("live", "p-period", 0)]);
    store.remembered.set("old:claude-code:p-period", {
      totalTokens: 500_000,
      meteredTokens: 450_000,
      reportedTokens: 0,
      usedTokens: 450_000,
      warningFraction: 0.8,
      hardStop: true,
      resetPeriod: "daily",
      lastResetAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
      ownerPrincipal: "p-period",
    });

    (await runAsCaller("p-period", () => serviceFor(store).reserveSpend("live"))).release();
  });
});
