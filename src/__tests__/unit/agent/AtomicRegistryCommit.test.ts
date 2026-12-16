import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../../../domain/agent-orchestration-types";
import { AgentStore } from "../../../infrastructure/agent/AgentStore";
import type { IssueClaim } from "../../../infrastructure/agent/IssueClaimStore";
import { clearItemHeartbeatTargets } from "../../../infrastructure/agent/ItemHeartbeatStore";
import type { AgentContextService } from "../../../services/agent/AgentContextService";
import type { AgentFieldProvisioner } from "../../../services/agent/AgentFieldProvisioner";
import { TaskCheckoutService } from "../../../services/agent/TaskCheckoutService";
import { BoardFake } from "../../helpers/BoardFake";
import { FakeGitHub } from "../../helpers/FakeGitHub";

/**
 * A claim and the claiming agent's current task are one registry commit: no
 * observer, crash or concurrent writer ever sees one without the other.
 */

const PROJECT = "P1";
const BRANCH = "agent-registry";
const instantly = async (): Promise<void> => {};

function agent(id: string): Agent {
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

function claimFor(agentId: string, issueNumber = 7): IssueClaim {
  return { issueNumber, agentId, claimedAt: new Date().toISOString(), kind: "work" };
}

const working =
  (issue: string) =>
  (fresh: Agent): Agent => ({
    ...fresh,
    currentTaskId: issue,
    status: "working",
  });

function storeWorld(agents: Agent[]) {
  const github = new FakeGitHub();
  github.seedRegistry(agents);
  const store = new AgentStore(github.asFactory(), { sleep: instantly });
  const claims = (): Record<string, { agentId: string }> => {
    const text = github.fileText(BRANCH, "claims.json");
    return text ? JSON.parse(text).claims : {};
  };
  return { github, store, claims };
}

function serviceWorld() {
  const github = new FakeGitHub();
  github.seedRegistry([agent("a")]);
  const board = new BoardFake();
  board.addIssue({ number: 1, items: [{ id: "item-1", projectId: PROJECT }] });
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
  return { github, store, service };
}

describe("claim and agent record in one commit", () => {
  beforeEach(() => {
    clearItemHeartbeatTargets();
  });

  it("checkout_task adds exactly one registry commit, touching claims and agent record", async () => {
    const w = serviceWorld();
    const before = w.github.commitCount(BRANCH);

    const result = await w.service.checkoutTask("a", { projectId: PROJECT });

    expect(result.success).toBe(true);
    expect(w.github.commitCount(BRANCH) - before).toBe(1);
    const tip = w.github.branchHistory(BRANCH).at(-1);
    expect([...(tip?.paths ?? [])].sort()).toEqual(["claims.json", "registry.json"]);
  });

  it("release_task adds exactly one registry commit and clears claim and pointer", async () => {
    const w = serviceWorld();
    await w.service.checkoutTask("a", { projectId: PROJECT });
    const before = w.github.commitCount(BRANCH);

    const released = await w.service.releaseTask("a", "1", "switching");

    expect(released.success).toBe(true);
    expect(w.github.commitCount(BRANCH) - before).toBe(1);
    const tip = w.github.branchHistory(BRANCH).at(-1);
    expect([...(tip?.paths ?? [])].sort()).toEqual(["claims.json", "registry.json"]);
    expect(JSON.parse(w.github.fileText(BRANCH, "claims.json") as string).claims).toEqual({});
    expect(w.github.registryAgents()[0]?.currentTaskId).toBeUndefined();
  });

  it("reads of either file return the combined write at once", async () => {
    const w = storeWorld([agent("a")]);

    await w.store.acquireIssueClaimWithAgent(claimFor("a"), working("7"));

    expect((await w.store.getAgent("a"))?.currentTaskId).toBe("7");
    expect((await w.store.getIssueClaim(7))?.agentId).toBe("a");
  });

  it("a concurrent single-file writer winning the head is retried and both updates survive", async () => {
    const w = storeWorld([agent("a"), agent("b")]);
    w.github.pauseWrites();

    const combined = w.store.acquireIssueClaimWithAgent(claimFor("a"), working("7"));
    await w.github.waitForPendingWrites(1); // the combined updateRef
    const rival = w.store.updateAgent("b", (fresh) => ({ ...fresh, status: "working" }));
    await w.github.waitForPendingWrites(2); // the rival's Contents PUT

    w.github.releaseOneWrite(1); // rival commits first: the head moves
    w.github.releaseOneWrite(0); // the combined updateRef is now not a fast-forward
    w.github.releaseWrites();

    expect((await combined).acquired).toBe(true);
    await rival;
    const agents = w.github.registryAgents();
    expect(agents.find((a) => a.id === "a")?.currentTaskId).toBe("7");
    expect(agents.find((a) => a.id === "b")?.status).toBe("working");
    expect(w.claims()["7"]?.agentId).toBe("a");
  });

  it("two concurrent claims of one issue: exactly one wins, the loser's record stays untouched", async () => {
    const w = storeWorld([agent("a"), agent("b")]);

    const [ra, rb] = await Promise.all([
      w.store.acquireIssueClaimWithAgent(claimFor("a"), working("7")),
      w.store.acquireIssueClaimWithAgent(claimFor("b"), working("7")),
    ]);

    expect([ra.acquired, rb.acquired].filter(Boolean)).toHaveLength(1);
    const winner = ra.acquired ? "a" : "b";
    const loser = ra.acquired ? "b" : "a";
    expect(w.claims()["7"]?.agentId).toBe(winner);
    const agents = w.github.registryAgents();
    expect(agents.find((a) => a.id === winner)?.currentTaskId).toBe("7");
    expect(agents.find((a) => a.id === loser)?.currentTaskId).toBeUndefined();
    const refused = ra.acquired ? rb : ra;
    expect(refused.acquired === false && "holder" in refused && refused.holder.agentId).toBe(
      winner
    );
  });

  it("a failure before the ref moves leaves neither file changed: no orphan claim", async () => {
    const w = storeWorld([agent("a")]);
    const commitsBefore = w.github.commitCount(BRANCH);
    w.github.rejectRefUpdates({ status: 500, message: "boom" });

    await expect(w.store.acquireIssueClaimWithAgent(claimFor("a"), working("7"))).rejects.toThrow();

    expect(w.github.commitCount(BRANCH)).toBe(commitsBefore);
    expect(w.claims()).toEqual({});
    expect(w.github.registryAgents()[0]?.currentTaskId).toBeUndefined();
  });

  it("an unregistered agent claims nothing", async () => {
    const w = storeWorld([agent("a")]);

    await expect(
      w.store.acquireIssueClaimWithAgent(claimFor("ghost"), working("7"))
    ).rejects.toThrow(/ghost/);

    expect(w.claims()).toEqual({});
  });

  it("parallel checkouts by one agent leave exactly one claim and the agent on one task (AG-03)", async () => {
    const w = storeWorld([agent("a")]);
    const take = (issue: string) => (fresh: Agent) =>
      fresh.currentTaskId !== undefined && fresh.currentTaskId !== issue
        ? {
            refuse: {
              code: "TASK_ALREADY_HELD" as const,
              message: `holds ${fresh.currentTaskId}`,
            },
          }
        : working(issue)(fresh);

    const results = await Promise.all([
      w.store.acquireIssueClaimWithAgent(claimFor("a", 1), take("1")),
      w.store.acquireIssueClaimWithAgent(claimFor("a", 2), take("2")),
    ]);

    expect(results.filter((r) => r.acquired)).toHaveLength(1);
    expect(Object.keys(w.claims())).toHaveLength(1);
    const pointer = w.github.registryAgents()[0]?.currentTaskId;
    expect(Object.keys(w.claims())).toEqual([pointer]);
  });

  it("an orphan claim (holder holds nothing) is swept by reclaim_stale and no longer blocks the task (AG-01)", async () => {
    const w = serviceWorld();
    await w.store.acquireIssueClaimWithAgent(claimFor("a", 1), working("1"));
    // The crash artifact of the old two-step end: the pointer is gone, the claim stayed.
    await w.store.updateAgent("a", (fresh) => ({
      ...fresh,
      currentTaskId: undefined,
      status: "idle",
    }));
    expect(await w.store.listIssueClaims()).toHaveLength(1);

    const result = await w.service.reclaimStaleTasks();

    expect(result.orphanClaimsFreed).toBe(1);
    expect(await w.store.listIssueClaims()).toHaveLength(0);
  });

  it("a deregistered agent that spent budget gets the spend back when it registers again (AG-08)", async () => {
    const spent = {
      totalTokens: 100,
      meteredTokens: 60,
      reportedTokens: 0,
      usedTokens: 60,
      warningFraction: 0.8,
      hardStop: true,
    };
    const w = storeWorld([{ ...agent("a"), agentKey: "k-a", budget: spent }]);

    await w.store.removeAgentCascade("a");
    await w.store.createAgent({
      ...agent("a2"),
      agentKey: "k-a",
      budget: { ...spent, meteredTokens: 0, usedTokens: 0, totalTokens: 1_000_000 },
    });

    const reborn = w.github.registryAgents().find((a) => a.id === "a2");
    expect(reborn?.budget).toMatchObject({ totalTokens: 100, meteredTokens: 60 });
  });
});
