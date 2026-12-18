import { describe, expect, it, vi } from "vitest";
import {
  classifyAgentHealth,
  countHealth,
  isBudgetSpent,
  staleBulkNext,
} from "../../../domain/agent-health";
import type { Agent, AgentBudget } from "../../../domain/agent-orchestration-types";
import type { NextAction } from "../../../domain/contract/actions";
import type { AgentStore } from "../../../infrastructure/agent/AgentStore";
import type {
  GitHubProjectSnapshotRepository,
  GitHubSnapshotData,
} from "../../../infrastructure/github/repositories/GitHubProjectSnapshotRepository";
import { AgentBudgetService } from "../../../services/agent/AgentBudgetService";
import { AgentQueryService } from "../../../services/agent/AgentQueryService";
import { BriefService } from "../../../services/briefs/BriefService";
import { InsightService } from "../../../services/insights/InsightService";
import { ProjectSnapshotService } from "../../../services/insights/ProjectSnapshotService";
import { InMemoryAgentStore } from "../../helpers/InMemoryAgentStore";

const NOW = new Date("2026-12-07T12:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

const budget = (used: number, total: number): AgentBudget => ({
  totalTokens: total,
  meteredTokens: 0,
  reportedTokens: used,
  usedTokens: used,
  warningFraction: 0.8,
  hardStop: true,
  resetPeriod: "never",
});

const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
  id,
  name: id,
  role: "engineer",
  runtime: "custom",
  capabilities: [],
  status: "idle",
  registeredAt: minutesAgo(5000),
  lastHeartbeat: minutesAgo(2),
  ...over,
});

function boardData(readyItems = 3): GitHubSnapshotData {
  return {
    projectId: "PVT_1",
    title: "Board",
    repo: { owner: "o", repo: "r" },
    takenAt: NOW.toISOString(),
    graphqlCost: 1,
    pages: 1,
    truncation: { items: false, pullRequests: false, milestones: false, notes: [] },
    totals: { items: readyItems, pullRequests: 0, milestones: 0 },
    items: Array.from({ length: readyItems }, (_, i) => ({
      itemId: `i${i}`,
      number: 100 + i,
      nodeId: `I_${i}`,
      title: `Ready ${i}`,
      url: "u",
      state: "open" as const,
      status: "Todo",
      labels: [],
      assignees: [],
      createdAt: minutesAgo(60),
      updatedAt: minutesAgo(60),
      fields: {},
      rejectionCount: 0,
      blockedBy: [],
    })),
    milestones: [],
    iterations: [],
    pullRequests: [],
  } as unknown as GitHubSnapshotData;
}

/** The real stack on ONE registry: snapshot -> briefs, insights; registry -> swarm status. */
function stack(agents: Agent[], readyItems = 3) {
  const store = new InMemoryAgentStore(agents);
  const asStore = store as unknown as AgentStore;
  const snapshots = new ProjectSnapshotService(
    { read: async () => boardData(readyItems) } as unknown as GitHubProjectSnapshotRepository,
    asStore,
    undefined,
    { now: () => NOW }
  );
  const briefs = new BriefService({ snapshots, now: () => NOW });
  const insights = new InsightService({
    snapshots,
    state: {
      read: async () => ({
        version: 1,
        updatedAt: NOW.toISOString(),
        firstSeen: {},
        acks: {},
        snoozes: {},
      }),
      update: async (_projectId, mutate) =>
        mutate({
          version: 1,
          updatedAt: NOW.toISOString(),
          firstSeen: {},
          acks: {},
          snoozes: {},
        }),
    },
    now: () => NOW,
  });
  const query = new AgentQueryService({
    factory: {} as never,
    store: asStore,
    budgets: new AgentBudgetService(asStore),
    heartbeats: { resolve: vi.fn(async () => new Map()) },
    workProducts: { listForIssue: async () => [] },
    completedToday: async () => new Map(),
    reworkFeedback: async () => undefined,
    now: () => NOW,
  });
  return { briefs, insights, query };
}

/** A fleet that exercises every state, the live-run disagreements included. */
const FLEET: Agent[] = [
  // Spent budget: the owner and its subagent are exhausted.
  agent("owner-spent", { status: "working", currentTaskId: "10", budget: budget(1000, 1000) }),
  agent("sub-spent", { status: "budget_exhausted", parentAgentId: "owner-spent" }),
  // The live bug: status says budget_exhausted, the counters say 1000 of 200000 tokens.
  agent("ghost-status", { status: "budget_exhausted", budget: budget(1000, 200_000) }),
  agent("stale-claim", { status: "working", currentTaskId: "11", lastHeartbeat: minutesAgo(500) }),
  agent("stale-idle-1", { lastHeartbeat: minutesAgo(900) }),
  agent("stale-idle-2", { lastHeartbeat: minutesAgo(900) }),
  agent("blocked-1", { status: "blocked", currentTaskId: "12" }),
  agent("working-1", { status: "working", currentTaskId: "13" }),
  agent("review-1", {
    status: "needs_review",
    currentTaskId: "14",
    lastHeartbeat: minutesAgo(900),
  }),
  agent("idle-1"),
  agent("idle-2"),
  agent("away", { status: "offline", lastHeartbeat: minutesAgo(900) }),
  agent("copilot-7", {
    status: "working",
    currentTaskId: "7",
    lastHeartbeat: undefined,
    metadata: { external: "copilot" },
  }),
];

describe("one definition of agent health (3ib.4)", () => {
  it("classifies by one precedence: exhausted, offline, stale, blocked, working, idle", () => {
    const ctx = { now: NOW.getTime(), staleLimitMinutes: 30 };
    const at = (m: number) => minutesAgo(m);
    const of = (over: Parameters<typeof classifyAgentHealth>[0]) =>
      classifyAgentHealth(over, ctx).state;
    expect(of({ status: "blocked", lastSeenAt: at(500), budgetExhausted: true })).toBe("exhausted");
    expect(of({ status: "offline", lastSeenAt: at(500) })).toBe("offline");
    expect(of({ status: "idle", lastSeenAt: at(31) })).toBe("stale");
    expect(of({ status: "blocked", lastSeenAt: at(500) })).toBe("stale");
    expect(of({ status: "blocked", lastSeenAt: at(1) })).toBe("blocked");
    expect(of({ status: "idle", currentTaskId: "5", lastSeenAt: at(1) })).toBe("working");
    expect(of({ status: "idle", lastSeenAt: at(1) })).toBe("idle");
    // A claim that never heartbeated is stale; a task awaiting review and an external worker never are.
    expect(of({ status: "working", currentTaskId: "5" })).toBe("stale");
    expect(of({ status: "needs_review", currentTaskId: "5", lastSeenAt: at(900) })).toBe("working");
    expect(of({ status: "working", currentTaskId: "5", external: true })).toBe("working");
  });

  it("judges silence against a sub-minute limit exactly, as reclaim_stale does", () => {
    const now = Date.parse("2026-01-01T12:00:00Z");
    const health = classifyAgentHealth(
      {
        status: "working",
        currentTaskId: "7",
        lastSeenAt: new Date(now - 20_000).toISOString(),
      },
      { now, staleLimitMinutes: 0.25 }
    );
    expect(health.state).toBe("stale");
    expect(health.silentMinutes).toBe(0);
  });

  it("never calls an agent with tokens left exhausted, whatever its status says", () => {
    const ctx = { now: NOW.getTime(), staleLimitMinutes: 30 };
    expect(
      classifyAgentHealth(
        { status: "budget_exhausted", lastSeenAt: minutesAgo(1), budgetExhausted: false },
        ctx
      ).state
    ).toBe("idle");
    expect(isBudgetSpent({ usedTokens: 1000, totalTokens: 200_000 })).toBe(false);
    expect(isBudgetSpent({ usedTokens: 200_000, totalTokens: 200_000 })).toBe(true);
    expect(isBudgetSpent({ usedTokens: 200_000, totalTokens: 200_000, hardStop: false })).toBe(
      false
    );
  });

  it("gives identical counts from attention, get_swarm_status and the insights on one registry", async () => {
    const { briefs, insights, query } = stack(FLEET);

    const brief = await briefs.swarmAttention("PVT_1");
    const { status } = await query.swarmStatus({ limit: 100 });
    const list = await insights.list({ projectId: "PVT_1", role: "orchestrator", limit: 50 });

    const expected = {
      exhausted: 2, // owner-spent + its subagent
      stale: 3, // stale-claim + two silent idle agents
      blocked: 1,
      working: 3, // working-1, review-1 (awaiting review), copilot-7 (external)
      idle: 3, // idle-1, idle-2 and ghost-status (1000 of 200000 tokens)
      offline: 1,
    };
    expect(brief.swarm.fleet).toEqual(expected);
    expect({
      exhausted: status.exhausted,
      stale: status.stale,
      blocked: status.blocked,
      working: status.working,
      idle: status.idle,
      offline: status.offline,
    }).toEqual(expected);
    expect(status.totalAgents).toBe(FLEET.length);
    expect(Object.values(expected).reduce((a, b) => a + b, 0)).toBe(FLEET.length);

    // The attention groups and the insights say the same numbers.
    const group = (reason: string) =>
      brief.swarm.groups.find((g) => g.reason === reason)?.count ?? 0;
    expect(group("budget_exhausted")).toBe(expected.exhausted);
    expect(group("stale")).toBe(expected.stale);
    expect(group("blocked")).toBe(expected.blocked);
    expect(group("idle_with_work_available")).toBe(expected.idle);

    const stale = list.items.find((i) => i.type === "agent_stale");
    expect(stale?.evidence.find((e) => e.metric === "stale_agents")?.value).toBe(expected.stale);
    expect(stale?.agentIds?.sort()).toEqual(["stale-claim", "stale-idle-1", "stale-idle-2"]);
    const idleWork = list.items.find((i) => i.type === "unowned_ready_work");
    expect(idleWork?.evidence.find((e) => e.metric === "idle_agents")?.value).toBe(expected.idle);
    const exhausted = list.items.find((i) => i.type === "budget_exhausted");
    expect(exhausted?.agentIds?.sort()).toEqual(["owner-spent", "sub-spent"]);

    // The status of the "stopped" agent in the live run agrees with get_budget: not exhausted.
    const ghost = status.agents.items.find((a) => a.id === "ghost-status");
    expect(ghost).toMatchObject({ health: "idle", budget: { isExhausted: false } });
    expect(await query.agentHealth("ghost-status")).toMatchObject({ state: "idle" });
    expect(await query.agentHealth("owner-spent")).toMatchObject({ state: "exhausted" });
    expect(await query.agentHealth("nobody")).toBeUndefined();
  });

  it("excludes stale and offline agents from the idle count of the insights", async () => {
    const { insights } = stack([
      agent("fresh-idle"),
      agent("silent-idle", { lastHeartbeat: minutesAgo(900) }),
      agent("away", { status: "offline" }),
    ]);
    const list = await insights.list({ projectId: "PVT_1", role: "orchestrator" });
    const idleWork = list.items.find((i) => i.type === "unowned_ready_work");
    expect(idleWork?.evidence.find((e) => e.metric === "idle_agents")?.value).toBe(1);
    expect(idleWork?.agentIds).toEqual(["fresh-idle"]);
  });

  it("judges each agent against its role's stale limit in the team policy", async () => {
    const store = new InMemoryAgentStore([
      agent("w", {
        role: "engineer",
        status: "working",
        currentTaskId: "1",
        lastHeartbeat: minutesAgo(60),
      }),
      agent("r", {
        role: "reviewer",
        status: "working",
        currentTaskId: "2",
        lastHeartbeat: minutesAgo(60),
      }),
    ]);
    const asStore = store as unknown as AgentStore;
    const query = new AgentQueryService({
      factory: {} as never,
      store: asStore,
      budgets: new AgentBudgetService(asStore),
      heartbeats: { resolve: async () => new Map() },
      workProducts: { listForIssue: async () => [] },
      completedToday: async () => new Map(),
      reworkFeedback: async () => undefined,
      opsPolicy: {
        get: async () =>
          ({
            version: 1,
            updatedAt: NOW.toISOString(),
            stale: { defaultMinutes: 30, perRole: { reviewer: 120 } },
            workLoop: { requireReview: true, requireLinkedPr: true, reviewerRoleRequired: false },
            insights: { ackTtlHours: 168, thresholds: {} },
          }) as never,
      },
      now: () => NOW,
    });
    const { status } = await query.swarmStatus({ limit: 10 });
    expect(status.agents.items.map((a) => `${a.id}:${a.health}`)).toEqual(["w:stale", "r:working"]);
    // A flat staleAfterMinutes overrides every role.
    const flat = await query.swarmStatus({ staleAfterMinutes: 200, limit: 10 });
    expect(flat.status.stale).toBe(0);
  });
});

describe("attention and swarm status are bounded, sorted and grouped (3ib.7)", () => {
  /** 61 agents like the live run: 5 exhausted, 25 stale, 21 idle with work, 10 healthy. */
  const bigFleet = (): Agent[] => [
    ...Array.from({ length: 5 }, (_, i) =>
      agent(`agent-17966329690${i}-spent`, {
        status: "working",
        currentTaskId: String(200 + i),
        budget: budget(200_000, 200_000),
      })
    ),
    ...Array.from({ length: 25 }, (_, i) =>
      agent(`agent-17966329691${String(i).padStart(2, "0")}-gone`, {
        status: i < 5 ? "working" : "idle",
        ...(i < 5 ? { currentTaskId: String(300 + i) } : {}),
        lastHeartbeat: minutesAgo(67_529),
      })
    ),
    ...Array.from({ length: 21 }, (_, i) =>
      agent(`agent-17966329692${String(i).padStart(2, "0")}-idle`)
    ),
    ...Array.from({ length: 10 }, (_, i) =>
      agent(`agent-17966329693${i}-busy`, { status: "working", currentTaskId: String(400 + i) })
    ),
  ];

  // ~2 KB; dry-run next calls carry their declared write/destructive effect (8s6.21), not "read".
  it("keeps the default attention response under 2.1KB for 61 agents", async () => {
    const { briefs } = stack(bigFleet());
    const brief = await briefs.swarmAttention("PVT_1", { limit: 3, view: "summary" });
    expect(brief.swarm.agentsTotal).toBe(61);
    expect(JSON.stringify(brief).length).toBeLessThan(2100);
  });

  it("groups by reason with a count, three examples and one bulk call, most urgent group first", async () => {
    const { briefs } = stack(bigFleet());
    const { swarm } = await briefs.swarmAttention("PVT_1", { limit: 5 });

    expect(swarm.groups.map((g) => `${g.reason}:${g.count}`)).toEqual([
      "budget_exhausted:5",
      "stale:25",
      "idle_with_work_available:21",
    ]);
    for (const g of swarm.groups) expect(g.examples.length).toBeLessThanOrEqual(3);

    const stale = swarm.groups.find((g) => g.reason === "stale");
    // 5 stale agents hold a claim (reclaim preview), 20 hold none (registry-cleanup preview).
    expect(stale?.next.map((n) => `${n.args.action}:${n.args.dryRun}`)).toEqual([
      "reclaim_stale:true",
      "cleanup_registry:true",
    ]);
    // Several agents: no ids, the sweep judges each by its role's limit.
    expect(stale?.next[0]?.args).toEqual({ action: "reclaim_stale", dryRun: true });
    expect(stale?.summary).toMatch(/25 agents/);
    expect(JSON.stringify(stale?.next)).not.toContain("get_activity");
  });

  it("pages the rows most urgent first and every agent appears exactly once", async () => {
    const { briefs } = stack(bigFleet());
    const seen: string[] = [];
    const reasons: string[] = [];
    let cursor: string | undefined;
    do {
      const { swarm } = await briefs.swarmAttention("PVT_1", { limit: 20, cursor });
      seen.push(...swarm.attention.items.map((r) => r.agentId));
      reasons.push(...swarm.attention.items.map((r) => r.reason));
      cursor = swarm.attention.pageInfo.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(51);
    expect(new Set(seen).size).toBe(51);
    // Severity first: exhausted, then stale (claim holders ahead of the rest), then idle with work.
    expect(reasons.slice(0, 5)).toEqual(Array(5).fill("budget_exhausted"));
    expect(reasons.slice(5, 30)).toEqual(Array(25).fill("stale"));
    expect(reasons.slice(30)).toEqual(Array(21).fill("idle_with_work_available"));
    const first = await briefs.swarmAttention("PVT_1", { limit: 20 });
    expect(first.swarm.attention.total).toBe(51);
    expect(first.swarm.attention.items[5]?.agentId).toMatch(/-gone$/);
    expect(first.swarm.attention.items.slice(5, 10).every((r) => r.agentId.includes("-gone"))).toBe(
      true
    );
  });

  it("a stale agent's next call reclaims or cleans up, never just reads its activity", async () => {
    const { briefs } = stack(FLEET);
    const { swarm } = await briefs.swarmAttention("PVT_1");
    const byAgent = new Map(swarm.attention.items.map((r) => [r.agentId, r]));
    expect(byAgent.get("stale-claim")?.next?.[0]?.args).toMatchObject({
      action: "reclaim_stale",
      agentIds: ["stale-claim"],
      dryRun: true,
    });
    expect(byAgent.get("stale-idle-1")?.next?.[0]?.args).toMatchObject({
      action: "cleanup_registry",
      dryRun: true,
    });
  });

  it("swarm status lists the agents that need action first and carries the bulk calls", async () => {
    const { query } = stack(bigFleet());
    const { status, nextActions } = await query.swarmStatus({ limit: 10 });
    expect(status.totalAgents).toBe(61);
    expect(status.agents.items).toHaveLength(10);
    expect(status.agents.pageInfo.hasMore).toBe(true);
    expect(status.agents.items.slice(0, 5).every((a) => a.health === "exhausted")).toBe(true);
    expect(status.agents.items.slice(5).every((a) => a.health === "stale")).toBe(true);
    // Stale claim holders precede stale agents holding nothing.
    expect(status.agents.items.slice(5, 10).every((a) => a.currentTask !== null)).toBe(true);
    expect(nextActions.map((n: NextAction) => n.args.action)).toEqual([
      "reclaim_stale",
      "cleanup_registry",
    ]);
  });

  it("staleBulkNext names only what applies", () => {
    const stale = (id: string, holdsClaim: boolean) => ({
      id,
      health: {
        state: "stale" as const,
        silentMinutes: 500,
        staleLimitMinutes: holdsClaim ? 30 : 120,
        holdsClaim,
      },
    });
    expect(staleBulkNext([stale("a", false)]).map((n) => n.args.action)).toEqual([
      "cleanup_registry",
    ]);
    expect(staleBulkNext([stale("a", true)]).map((n) => n.args.action)).toEqual(["reclaim_stale"]);
    expect(countHealth([stale("a", true).health, stale("b", false).health]).stale).toBe(2);
  });
});
