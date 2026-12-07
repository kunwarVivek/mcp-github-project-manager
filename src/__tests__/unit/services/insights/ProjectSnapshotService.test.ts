import { describe, expect, it, vi } from "vitest";
import type { Agent } from "../../../../domain/agent-orchestration-types";
import type { AgentStore } from "../../../../infrastructure/agent/AgentStore";
import type {
  GitHubProjectSnapshotRepository,
  GitHubSnapshotData,
} from "../../../../infrastructure/github/repositories/GitHubProjectSnapshotRepository";
import { ProjectSnapshotService } from "../../../../services/insights/ProjectSnapshotService";

function data(over: Partial<GitHubSnapshotData> = {}): GitHubSnapshotData {
  return {
    projectId: "PVT_1",
    title: "Board",
    repo: { owner: "o", repo: "r" },
    takenAt: "2026-12-07T00:00:00.000Z",
    graphqlCost: 9,
    pages: 4,
    truncation: { items: false, pullRequests: false, milestones: false, notes: [] },
    totals: { items: 1, pullRequests: 0, milestones: 0 },
    items: [
      {
        itemId: "i1",
        number: 42,
        nodeId: "I_42",
        title: "t",
        url: "u",
        state: "open",
        labels: [],
        assignees: [],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        fields: {},
        claimedBy: "ghost",
        rejectionCount: 0,
        blockedBy: [],
      },
    ],
    milestones: [],
    iterations: [],
    pullRequests: [],
    ...over,
  };
}

const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
  id,
  name: id,
  role: "engineer",
  runtime: "custom",
  capabilities: [],
  status: "idle",
  registeredAt: "2026-12-01T00:00:00.000Z",
  ...over,
});

function make(opts: {
  agents?: Agent[] | Error;
  read?: () => Promise<GitHubSnapshotData>;
  ledgerSize?: number;
  ttlMs?: number;
  clock?: { t: number };
}) {
  const read = vi.fn(opts.read ?? (async () => data()));
  const listAgents = vi.fn(async () => {
    if (opts.agents instanceof Error) throw opts.agents;
    return opts.agents ?? [];
  });
  const clock = opts.clock ?? { t: 0 };
  const svc = new ProjectSnapshotService(
    { read } as unknown as GitHubProjectSnapshotRepository,
    { listAgents } as unknown as AgentStore,
    opts.ledgerSize === undefined
      ? undefined
      : ({ size: opts.ledgerSize, pending: () => [] } as never),
    { ttlMs: opts.ttlMs ?? 1000, now: () => new Date(clock.t) }
  );
  return { svc, read, listAgents, clock };
}

describe("ProjectSnapshotService", () => {
  it("shares one GitHub read between concurrent and repeated takes within the TTL", async () => {
    const { svc, read } = make({});
    const [a, b] = await Promise.all([svc.take("PVT_1"), svc.take("PVT_1")]);
    const c = await svc.take("PVT_1");

    expect(read).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    expect(c).toBe(a);
  });

  it("re-reads after the TTL, on fresh, and for a different project or cap", async () => {
    const { svc, read, clock } = make({ ttlMs: 1000 });
    await svc.take("PVT_1");
    clock.t = 1500;
    await svc.take("PVT_1");
    await svc.take("PVT_1", { fresh: true });
    await svc.take("PVT_2");
    await svc.take("PVT_1", { maxItems: 10 });
    expect(read).toHaveBeenCalledTimes(5);
  });

  it("does not memoize a failed read", async () => {
    let calls = 0;
    const { svc } = make({
      read: async () => {
        if (calls++ === 0) throw new Error("rate limited");
        return data();
      },
    });
    await expect(svc.take("PVT_1")).rejects.toThrow("rate limited");
    await expect(svc.take("PVT_1")).resolves.toMatchObject({ meta: { projectId: "PVT_1" } });
  });

  it("carries truncation and cost through so detectors know the read was partial", async () => {
    const { svc } = make({
      read: async () =>
        data({
          graphqlCost: 41,
          truncation: {
            items: true,
            pullRequests: false,
            milestones: false,
            notes: ["items capped at 2000 of 2310"],
          },
          totals: { items: 2310, pullRequests: 0, milestones: 0 },
        }),
    });
    const snap = await svc.take("PVT_1");
    expect(snap.meta.truncation.items).toBe(true);
    expect(snap.meta.totals.items).toBe(2310);
    expect(snap.meta.graphqlCost).toBe(41);
  });

  it("charges a subagent's budget to its root and exposes registry-vs-board claim drift inputs", async () => {
    const root = agent("root", {
      budget: {
        totalTokens: 1000,
        meteredTokens: 0,
        reportedTokens: 0,
        usedTokens: 900,
        warningFraction: 0.8,
        hardStop: true,
      },
    });
    const child = agent("child", { parentAgentId: "root", status: "working", currentTaskId: "42" });
    const { svc } = make({ agents: [root, child], ledgerSize: 2 });
    const snap = await svc.take("PVT_1");

    const c = snap.agents.find((a) => a.id === "child");
    expect(c?.budget).toEqual({
      used: 900,
      total: 1000,
      warningFraction: 0.8,
      hardStop: true,
      ownerId: "root",
    });
    expect(snap.platform.unpaidDebitCount).toBe(2);
    expect(snap.platform.claimDrift.registryClaims).toEqual([{ agentId: "child", taskId: "42" }]);
    // the board says "ghost" holds #42 while the registry says "child": drift is visible
    expect(snap.platform.claimDrift.boardClaims).toEqual([{ number: 42, claimedBy: "ghost" }]);
  });

  it("survives a parent cycle in the registry", async () => {
    const a = agent("a", { parentAgentId: "b" });
    const b = agent("b", { parentAgentId: "a" });
    const { svc } = make({ agents: [a, b] });
    await expect(svc.take("PVT_1")).resolves.toHaveProperty("agents");
  });

  it("returns the board with registryError when the registry is unreadable, not a failure", async () => {
    const { svc } = make({ agents: new Error("registry 502") });
    const snap = await svc.take("PVT_1");
    expect(snap.agents).toEqual([]);
    expect(snap.platform.registryError).toBe("registry 502");
    expect(snap.items).toHaveLength(1);
  });
});

describe("ProjectSnapshotService live state", () => {
  it("invalidate makes the very next take re-read GitHub, so a mutation shows before the TTL ends", async () => {
    let state = "Todo";
    const { svc } = make({
      ttlMs: 30_000,
      read: async () => data({ items: [{ ...data().items[0], status: state }] } as never),
    });
    expect((await svc.take("PVT_1")).items[0]?.status).toBe("Todo");
    state = "Done";
    expect((await svc.take("PVT_1")).items[0]?.status).toBe("Todo"); // memoized
    svc.invalidate("PVT_1");
    expect((await svc.take("PVT_1")).items[0]?.status).toBe("Done");
  });

  it("names who owes the parked token debits, so the insight can say whose budget is short", async () => {
    const pending = [
      { id: 1, agentId: "sub1", budgetOwnerId: "root", tokens: 400 },
      { id: 2, agentId: "sub1", budgetOwnerId: "root", tokens: 500 },
      { id: 3, agentId: "other", tokens: 10 },
    ];
    const svc = new ProjectSnapshotService(
      { read: async () => data() } as unknown as GitHubProjectSnapshotRepository,
      { listAgents: async () => [] } as unknown as AgentStore,
      { size: 3, pending: () => pending } as never
    );
    const { platform } = await svc.take("PVT_1");
    expect(platform.unpaidDebits).toEqual([
      { agentId: "sub1", budgetOwnerId: "root", tokens: 900 },
      { agentId: "other", tokens: 10 },
    ]);
  });

  it("carries the repository's open PRDs, and survives the PRD read failing", async () => {
    const prd = {
      number: 9,
      title: "PRD",
      url: "u",
      createdAt: "2026-12-01T00:00:00.000Z",
      subIssueCount: 0,
      referencingIssueCount: 0,
    };
    const build = (listOpenPrds: () => Promise<(typeof prd)[]>) =>
      new ProjectSnapshotService(
        { read: async () => data() } as unknown as GitHubProjectSnapshotRepository,
        { listAgents: async () => [] } as unknown as AgentStore,
        undefined,
        { prds: { listOpenPrds } }
      );
    expect((await build(async () => [prd]).take("PVT_1")).prds).toEqual([prd]);
    const failing = await build(async () => {
      throw new Error("403");
    }).take("PVT_1");
    expect(failing.prds).toBeUndefined();
    expect(failing.items).toBeDefined();
  });
});
