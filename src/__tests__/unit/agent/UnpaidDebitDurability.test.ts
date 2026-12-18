import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../../../domain/agent-orchestration-types";
import { AGENT_REGISTRY_BRANCH } from "../../../domain/agent-orchestration-types";
import { AgentStore } from "../../../infrastructure/agent/AgentStore";
import { AgentBudgetService } from "../../../services/agent/AgentBudgetService";
import { UnpaidDebitLedger } from "../../../services/agent/UnpaidDebitLedger";
import { FakeGitHub } from "../../helpers/FakeGitHub";

const instantly = async (): Promise<void> => {};

const solo: Agent = {
  id: "solo",
  name: "solo",
  role: "engineer",
  runtime: "claude-code",
  capabilities: [],
  status: "idle",
  registeredAt: "2026-01-01T00:00:00Z",
  budget: {
    totalTokens: 1000,
    meteredTokens: 0,
    reportedTokens: 0,
    usedTokens: 0,
    warningFraction: 0.8,
    hardStop: true,
  },
};

interface Process {
  store: AgentStore;
  budget: AgentBudgetService;
  ledger: UnpaidDebitLedger;
}

/** A new process: its own ledger cache and services, the same GitHub. */
function freshProcess(github: FakeGitHub): Process {
  const store = new AgentStore(github.asFactory(), { sleep: instantly });
  const ledger = new UnpaidDebitLedger();
  return { store, budget: new AgentBudgetService(store, ledger), ledger };
}

describe("unpaid budget debits survive a restart and are shared by replicas", () => {
  let github: FakeGitHub;
  let first: Process;

  beforeEach(async () => {
    github = new FakeGitHub();
    first = freshProcess(github);
    await first.store.createAgent(solo);
  });

  async function failFirstDebit(): Promise<void> {
    const failing = vi
      .spyOn(first.store, "updateAgent")
      .mockRejectedValue(new Error("registry down"));
    const outcome = await first.budget.debitMeteredWithRetry("solo", 120);
    expect(outcome.ok).toBe(false);
    failing.mockRestore();
  }

  it("a fresh process still refuses to settle while the registry cannot be written (checkout stays DEBITS_UNSETTLED)", async () => {
    await failFirstDebit();

    const restarted = freshProcess(github);
    vi.spyOn(restarted.store, "updateAgent").mockRejectedValue(new Error("still down"));
    const settlement = await restarted.budget.settleUnpaidDebits("solo");

    expect(settlement.settledTokens).toBe(0);
    expect(settlement.outstanding).toHaveLength(1);
    expect(settlement.outstanding[0]).toMatchObject({ agentId: "solo", tokens: 120 });
  });

  it("a fresh process pays the debit into the budget once the registry is writable, exactly once", async () => {
    await failFirstDebit();

    const restarted = freshProcess(github);
    expect(await restarted.budget.settleUnpaidDebits("solo")).toMatchObject({
      settledTokens: 120,
      outstanding: [],
    });

    const status = await restarted.budget.getBudgetStatus("solo");
    expect(status.meteredTokens).toBe(120);
    // Another restart finds nothing left to pay: no double charge.
    const later = freshProcess(github);
    expect(await later.budget.settleUnpaidDebits("solo")).toEqual({
      settledTokens: 0,
      outstanding: [],
    });
    expect((await later.budget.getBudgetStatus("solo")).meteredTokens).toBe(120);
  });

  it("a debit another replica already paid is not paid again by the replica that parked it", async () => {
    await failFirstDebit();
    // The first process still holds the debit in memory.
    const replicaB = freshProcess(github);
    await replicaB.budget.settleUnpaidDebits("solo");

    const settlement = await first.budget.settleUnpaidDebits("solo");

    expect(settlement).toEqual({ settledTokens: 0, outstanding: [] });
    expect((await first.budget.getBudgetStatus("solo")).meteredTokens).toBe(120);
  });

  it("reserveSpend does not count a parked debit another replica already paid", async () => {
    await failFirstDebit();
    const replicaB = freshProcess(github);
    await replicaB.budget.settleUnpaidDebits("solo");
    expect(first.ledger.pending()).toHaveLength(1);

    const reservation = await first.budget.reserveSpend("solo");
    reservation.release();

    expect(first.ledger.pending()).toHaveLength(0);
  });

  it("keeps the debits on the registry branch next to registry.json", async () => {
    await failFirstDebit();

    expect(github.fileText(AGENT_REGISTRY_BRANCH, "unpaid-debits.json")).toContain('"tokens": 120');
  });
});
