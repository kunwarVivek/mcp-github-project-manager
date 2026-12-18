import { describe, expect, it } from "vitest";
import type { Agent } from "../../../domain/agent-orchestration-types";
import { checkoutRefusal } from "../../../domain/claim-state-machine";
import { applyAtomicAcquire, applyAtomicEnd } from "../../../infrastructure/agent/ClaimTransitions";
import type { ClaimsDocument, IssueClaim } from "../../../infrastructure/agent/IssueClaimStore";

const exhausted = {
  totalTokens: 10,
  meteredTokens: 10,
  reportedTokens: 0,
  usedTokens: 10,
  warningFraction: 0.8,
  hardStop: true,
};

function agent(id: string, over: Partial<Agent> = {}): Agent {
  return {
    id,
    name: id,
    role: "engineer",
    runtime: "claude-code",
    capabilities: [],
    status: "idle",
    registeredAt: "2026-01-01T00:00:00Z",
    ...over,
  };
}
const claimFor = (agentId: string, issueNumber = 7): IssueClaim => ({
  issueNumber,
  agentId,
  claimedAt: "2026-01-01T00:00:00Z",
  kind: "work",
});
const docWith = (...claims: IssueClaim[]): ClaimsDocument => ({
  version: 1,
  claims: Object.fromEntries(claims.map((c) => [String(c.issueNumber), c])),
});
const never = (): never => {
  throw new Error("missing");
};
/** The checkout mutator: guards run on the FRESH record inside the commit. */
const takeTask = (taskId: string) => (fresh: Agent) =>
  checkoutRefusal(fresh, taskId)
    ? { refuse: checkoutRefusal(fresh, taskId) as NonNullable<ReturnType<typeof checkoutRefusal>> }
    : { ...fresh, currentTaskId: taskId, status: "working" as const };

describe("atomic claim transitions", () => {
  it("refuses a second task for an agent that already holds one and writes nothing (AG-03)", () => {
    const claims = docWith(claimFor("a", 1));
    const agents = [agent("a", { currentTaskId: "1", status: "working" })];

    const result = applyAtomicAcquire(claims, agents, claimFor("a", 2), takeTask("2"), never);

    expect(result).toMatchObject({ acquired: false, refused: { code: "TASK_ALREADY_HELD" } });
    expect(claims.claims["2"]).toBeUndefined();
    expect(agents[0]?.currentTaskId).toBe("1");
  });

  it("keeps an exhausted agent exhausted: checkout is refused, status untouched (AG-04)", () => {
    const claims = docWith();
    const agents = [agent("a", { status: "budget_exhausted", budget: exhausted })];

    const result = applyAtomicAcquire(claims, agents, claimFor("a"), takeTask("7"), never);

    expect(result).toMatchObject({ acquired: false, refused: { code: "BUDGET_EXHAUSTED" } });
    expect(agents[0]?.status).toBe("budget_exhausted");
    expect(claims.claims["7"]).toBeUndefined();
  });

  it("takes over an orphan claim whose holder no longer holds the task (AG-01)", () => {
    const claims = docWith(claimFor("ghost"));
    const agents = [agent("a"), agent("holder", { currentTaskId: "99" })];

    const gone = applyAtomicAcquire(claims, agents, claimFor("a"), takeTask("7"), never);
    expect(gone).toMatchObject({ acquired: true });
    expect(claims.claims["7"]?.agentId).toBe("a");

    const claims2 = docWith(claimFor("holder"));
    const moved = applyAtomicAcquire(claims2, agents, claimFor("a"), takeTask("7"), never);
    expect(moved).toMatchObject({ acquired: true });
  });

  it("refuses a live claim", () => {
    const claims = docWith(claimFor("holder"));
    const agents = [agent("a"), agent("holder", { currentTaskId: "7", status: "working" })];

    const result = applyAtomicAcquire(claims, agents, claimFor("a"), takeTask("7"), never);

    expect(result).toMatchObject({ acquired: false, holder: { agentId: "holder" } });
  });

  it("ends claim and pointers in one step, and a refusing guard changes neither (AG-02/10)", () => {
    const claims = docWith(claimFor("a"));
    const agents = [agent("a", { currentTaskId: "7", status: "working" })];

    const refused = applyAtomicEnd(claims, agents, 7, ["a"], ["a"], () => undefined);
    expect(refused.ended).toBe(false);
    expect(claims.claims["7"]).toBeDefined();
    expect(agents[0]?.currentTaskId).toBe("7");

    const ended = applyAtomicEnd(claims, agents, 7, ["a"], ["a"], (fresh) => ({
      ...fresh,
      currentTaskId: undefined,
      status: "idle",
    }));
    expect(ended.ended).toBe(true);
    expect(claims.claims["7"]).toBeUndefined();
    expect(agents[0]).toMatchObject({ status: "idle", currentTaskId: undefined });
  });

  it("a replay that finds its own landed end answers the earlier end, not a refusal", () => {
    const guard = (fresh: Agent) =>
      fresh.currentTaskId === "7"
        ? { ...fresh, currentTaskId: undefined, status: "idle" as const }
        : undefined;
    const claims = docWith(claimFor("a"));
    const agents = [agent("a", { currentTaskId: "7", status: "working" })];
    const first = applyAtomicEnd(claims, agents, 7, ["a"], ["a"], guard);
    expect(first.ended).toBe(true);

    // Same state again (the commit landed): the guard now refuses, the replay still reports the end.
    const replay = applyAtomicEnd(claims, agents, 7, ["a"], ["a"], guard, first);
    expect(replay).toEqual(first);

    // A rival that changed the agent since is not our landing.
    const moved = [agent("a", { currentTaskId: "9", status: "working" })];
    expect(applyAtomicEnd(claims, moved, 7, ["a"], ["a"], guard, first).ended).toBe(false);

    // Nor is a claim that holders hold again.
    const reclaimed = docWith(claimFor("a"));
    expect(applyAtomicEnd(reclaimed, agents, 7, ["a"], ["a"], guard, first).ended).toBe(false);
  });

  it("commit evidence decides the landing: a rival that wrote the same records is not our end (8s6.60)", () => {
    const guard = (fresh: Agent) =>
      fresh.currentTaskId === "7"
        ? { ...fresh, currentTaskId: undefined, status: "idle" as const }
        : undefined;
    const claims = docWith(claimFor("a"));
    const agents = [agent("a", { currentTaskId: "7", status: "working" })];
    const first = applyAtomicEnd(claims, agents, 7, ["a"], ["a"], guard);

    // The state equals what the end wrote, but no commit of ours is in the history.
    expect(applyAtomicEnd(claims, agents, 7, ["a"], ["a"], guard, first, false).ended).toBe(false);
    // Ours is in the history: answered even though the record moved on since.
    const moved = [agent("a", { currentTaskId: "9", status: "working" })];
    expect(applyAtomicEnd(claims, moved, 7, ["a"], ["a"], guard, first, true)).toEqual(first);
  });

  it("without evidence only the keys the end changed are compared (8s6.61)", () => {
    const guard = (fresh: Agent) =>
      fresh.currentTaskId === "7"
        ? { ...fresh, currentTaskId: undefined, status: "idle" as const }
        : undefined;
    const claims = docWith(claimFor("a"));
    const agents = [agent("a", { currentTaskId: "7", status: "working" })];
    const first = applyAtomicEnd(claims, agents, 7, ["a"], ["a"], guard);

    // A heartbeat touched another key of the record after the end landed.
    const beaten = [{ ...agents[0], lastHeartbeat: "2030-01-01T00:00:00.000Z" } as Agent];
    expect(applyAtomicEnd(claims, beaten, 7, ["a"], ["a"], guard, first).ended).toBe(true);
  });
});
