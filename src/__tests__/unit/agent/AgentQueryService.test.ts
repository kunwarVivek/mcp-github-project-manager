import { describe, expect, it, vi } from "vitest";
import type { Agent, WorkProduct } from "../../../domain/agent-orchestration-types";
import { type ListResult, listResultViolations } from "../../../domain/contract";
import { type AgentQueryDeps, AgentQueryService } from "../../../services/agent/AgentQueryService";
import { InMemoryAgentStore } from "../../helpers/InMemoryAgentStore";

const NOW = new Date("2026-12-07T12:00:00Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();

const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
  id,
  name: id,
  role: "engineer",
  runtime: "claude-code",
  capabilities: [],
  status: "idle",
  registeredAt: minutesAgo(600),
  ...over,
});

const budgetOf = (agentId: string, over = {}) => ({
  agentId,
  agentName: agentId,
  totalTokens: 1000,
  meteredTokens: 0,
  reportedTokens: 100,
  usedTokens: 100,
  remainingTokens: 900,
  usagePercent: 10,
  isWarning: false,
  isExhausted: false,
  ...over,
});

function service(agents: Agent[], over: Partial<AgentQueryDeps> = {}) {
  const store = new InMemoryAgentStore(agents);
  const issuesGet = vi.fn(async () => ({
    data: { title: "Add login", html_url: "https://github.com/o/r/issues/42", state: "open" },
  }));
  const deps: AgentQueryDeps = {
    factory: {
      getConfig: () => ({ owner: "o", repo: "r" }),
      getOctokit: () => ({ rest: { issues: { get: issuesGet } } }),
    } as unknown as AgentQueryDeps["factory"],
    store,
    budgets: { getBudgetStatus: vi.fn(async (id: string) => budgetOf(id)) },
    heartbeats: { resolve: vi.fn(async () => new Map()) },
    workProducts: { listForIssue: vi.fn(async () => [] as WorkProduct[]) },
    completedToday: async () => new Map([["a2", 3]]),
    reworkFeedback: vi.fn(async () => undefined),
    now: () => NOW,
    ...over,
  };
  return { svc: new AgentQueryService(deps), deps, issuesGet };
}

/** Walks every page by following nextCursor, as an agent would. */
async function walk<T>(fetchPage: (cursor?: string) => Promise<ListResult<T>>): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await fetchPage(cursor);
    expect(listResultViolations(page)).toEqual([]);
    all.push(...page.items);
    cursor = page.pageInfo.nextCursor;
  } while (cursor);
  return all;
}

const fleet = Array.from({ length: 7 }, (_, i) =>
  agent(`a${i + 1}`, { role: i % 2 === 0 ? "engineer" : "reviewer" })
);

describe("AgentQueryService lists", () => {
  it("lists every agent exactly once by following nextCursor, and reports the total on the first page", async () => {
    const { svc } = service(fleet);
    const first = await svc.listAgentsPage({ limit: 3 });
    expect(first.total).toBe(7);
    expect(first.pageInfo.hasMore).toBe(true);

    const ids = (await walk((cursor) => svc.listAgentsPage({ limit: 3, cursor }))).map((a) => a.id);
    expect(ids).toEqual(["a1", "a2", "a3", "a4", "a5", "a6", "a7"]);
  });

  it("filters by role before paging, so a page is never short because of the filter", async () => {
    const { svc } = service(fleet);
    const reviewers = await walk((cursor) =>
      svc.listAgentsPage({ role: "reviewer", limit: 2, cursor })
    );
    expect(reviewers.map((a) => a.id)).toEqual(["a2", "a4", "a6"]);
  });

  it("rejects a cursor that is not ours instead of silently restarting", async () => {
    const { svc } = service(fleet);
    await expect(svc.listAgentsPage({ limit: 3, cursor: "bogus" })).rejects.toThrow(
      /Invalid cursor/
    );
  });

  it("activity resolves heartbeats only for the agents on the page and hides offline agents by default", async () => {
    const resolve = vi.fn(async (_registry: Agent[], _subjects?: Agent[]) => new Map());
    const agents = [...fleet.slice(0, 4), agent("gone", { status: "offline" })];
    const { svc } = service(agents, { heartbeats: { resolve } });

    const page = await svc.activityPage({ includeOffline: false, staleAfterMinutes: 30, limit: 2 });

    expect(page.items.map((e) => e.agent.id)).toEqual(["a1", "a2"]);
    expect(page.total).toBe(4);
    expect((resolve.mock.calls[0][1] ?? []).map((a) => a.id)).toEqual(["a1", "a2"]);
    expect(page.items[1].completedToday).toBe(3);

    const withOffline = await svc.activityPage({
      includeOffline: true,
      staleAfterMinutes: 30,
      limit: 10,
    });
    expect(withOffline.items.map((e) => e.agent.id)).toContain("gone");
  });

  it("lists a task's work products newest first, across pages", async () => {
    const wp = (n: number): WorkProduct => ({
      id: `wp-${n}`,
      agentId: "a1",
      taskId: "42",
      commitShas: [],
      filesChanged: [],
      summary: `s${n}`,
      submittedAt: minutesAgo(100 - n),
    });
    const { svc } = service([], {
      workProducts: { listForIssue: vi.fn(async () => [wp(1), wp(2), wp(3)]) },
    });

    const ids = (
      await walk((cursor) => svc.listWorkProductsPage({ issueNumber: 42, limit: 2, cursor }))
    ).map((p) => p.id);
    expect(ids).toEqual(["wp-3", "wp-2", "wp-1"]);
  });
});

describe("AgentQueryService.getAgentState", () => {
  const holder = agent("w1", {
    status: "working",
    currentTaskId: "42",
    currentTaskTitle: "stale title",
    lastHeartbeat: minutesAgo(50),
  });

  it("shows the held task with the issue's current title, url and state, the budget and staleness", async () => {
    const { svc } = service([holder], {
      heartbeats: {
        resolve: vi.fn(
          async () =>
            new Map([
              [
                "w1",
                {
                  lastHeartbeat: minutesAgo(45),
                  source: "project_item" as const,
                  progress: 60,
                  workBranch: "feat/login",
                },
              ],
            ])
        ),
      },
    });

    const state = await svc.getAgentState("w1", { staleAfterMinutes: 30 });

    expect(state?.task).toMatchObject({
      taskId: "42",
      issueNumber: 42,
      title: "Add login",
      url: "https://github.com/o/r/issues/42",
      issueState: "open",
      progress: 60,
      branch: "feat/login",
    });
    expect(state?.budget?.usagePercent).toBe(10);
    expect(state?.heartbeat).toMatchObject({
      ageMinutes: 45,
      isStale: true,
      staleAfterMinutes: 30,
    });
  });

  it("carries the newest rejection feedback while the agent is reworking the task", async () => {
    const feedback = { body: "## Agent Work Rejected\nTests red", rejectedAt: minutesAgo(20) };
    const { svc } = service([holder], { reworkFeedback: vi.fn(async () => feedback) });
    expect((await svc.getAgentState("w1"))?.reworkFeedback).toEqual(feedback);

    // Awaiting review: the old rejection is history, not a to-do.
    const submitted = agent("w1", { ...holder, status: "needs_review" });
    const { svc: reviewing } = service([submitted], {
      reworkFeedback: vi.fn(async () => feedback),
    });
    expect((await reviewing.getAgentState("w1"))?.reworkFeedback).toBeUndefined();
  });

  it("reports an unreadable issue or budget as a caveat instead of failing or pretending", async () => {
    const { svc, issuesGet } = service([holder], {
      budgets: {
        getBudgetStatus: vi.fn(async () => {
          throw new Error("registry down");
        }),
      },
    });
    issuesGet.mockRejectedValueOnce(new Error("404"));

    const state = await svc.getAgentState("w1");

    expect(state?.budget).toBeNull();
    expect(state?.task?.title).toBe("stale title");
    expect(state?.caveats.join(" ")).toMatch(/Issue #42 could not be read: 404/);
    expect(state?.caveats.join(" ")).toMatch(/Budget could not be read: registry down/);
  });

  it("returns undefined for an unregistered agent and no task for an idle one", async () => {
    const { svc } = service([agent("idle1")]);
    expect(await svc.getAgentState("ghost")).toBeUndefined();
    expect((await svc.getAgentState("idle1"))?.task).toBeNull();
  });
});

describe("AgentQueryService.swarmStatus", () => {
  it("counts the whole fleet while paging only the agent rows", async () => {
    const agents = [
      agent("a1", { status: "working", currentTaskId: "1", lastHeartbeat: minutesAgo(5) }),
      agent("a2", { status: "blocked", lastHeartbeat: minutesAgo(5) }),
      agent("a3", { status: "idle", lastHeartbeat: minutesAgo(500) }),
      agent("a4", { status: "idle", lastHeartbeat: minutesAgo(5) }),
    ];
    const { svc } = service(agents, {
      budgets: {
        getBudgetStatus: vi.fn(async (id: string) =>
          budgetOf(id, id === "a2" ? { isExhausted: true, usagePercent: 100 } : {})
        ),
      },
    });

    const { status } = await svc.swarmStatus({ staleAfterMinutes: 30, limit: 2 });

    // Each agent is in exactly one state: a2 is blocked AND exhausted, and exhausted wins;
    // a3 is idle but silent, so it is stale, not idle.
    expect(status).toMatchObject({
      totalAgents: 4,
      working: 1,
      idle: 1,
      blocked: 0,
      stale: 1,
      exhausted: 1,
      offline: 0,
    });
    // Most urgent first: exhausted, stale, working, idle.
    expect(status.agents.items.map((a) => `${a.id}:${a.health}`)).toEqual([
      "a2:exhausted",
      "a3:stale",
    ]);
    expect(status.agents.items).toHaveLength(2);
    expect(status.agents.pageInfo.hasMore).toBe(true);
  });
});

describe("external workers (Copilot) are never stale", () => {
  const copilot = agent("copilot-42", {
    status: "working",
    currentTaskId: "42",
    registeredAt: minutesAgo(5000),
    metadata: { external: "copilot", issueNumber: 42 },
  });

  it("activity and swarm status do not flag a heartbeat-less Copilot agent as stale, but still flag a silent native agent", async () => {
    const silent = agent("native", { status: "working", lastHeartbeat: minutesAgo(500) });
    const { svc } = service([copilot, silent]);

    const activity = await svc.activityPage({
      includeOffline: true,
      staleAfterMinutes: 30,
      limit: 10,
    });
    const byId = new Map(activity.items.map((e) => [e.agent.id, e]));
    expect(byId.get("copilot-42")?.isStale).toBe(false);
    expect(byId.get("native")?.isStale).toBe(true);

    const { status: swarm } = await svc.swarmStatus({ staleAfterMinutes: 30, limit: 10 });
    expect(swarm.stale).toBe(1);
  });
});

describe("AgentQueryService.getAgentState: review wait", () => {
  const reviewing = (over: Partial<Agent> = {}) =>
    agent("w1", { status: "needs_review", currentTaskId: "42", ...over });

  it("reports how long the submission has waited against the SLA", async () => {
    const { svc } = service(
      [reviewing({ reviewSubmittedAt: minutesAgo(90), lastHeartbeat: minutesAgo(2) })],
      { reviewSlaMinutes: 60 }
    );

    const state = await svc.getAgentState("w1");

    expect(state?.review).toEqual({
      submittedAt: minutesAgo(90),
      waitingMinutes: 90,
      slaMinutes: 60,
      overSla: true,
      silentMinutes: 2,
      submitterSilent: false,
    });
  });

  it("tells a silent submitter from a live one", async () => {
    const { svc } = service([
      reviewing({ reviewSubmittedAt: minutesAgo(90), lastHeartbeat: minutesAgo(45) }),
    ]);

    const review = (await svc.getAgentState("w1"))?.review;

    expect(review).toMatchObject({ silentMinutes: 45, submitterSilent: true });
  });

  it("a wait inside the SLA is not over it, and the default SLA is the review-queue threshold", async () => {
    const { svc } = service([reviewing({ reviewSubmittedAt: minutesAgo(30) })]);

    const review = (await svc.getAgentState("w1"))?.review;

    expect(review).toMatchObject({ waitingMinutes: 30, slaMinutes: 24 * 60, overSla: false });
  });

  it("a record with no submission time says the wait cannot be measured", async () => {
    const { svc } = service([reviewing()]);

    const state = await svc.getAgentState("w1");

    expect(state?.review).toMatchObject({ slaMinutes: 24 * 60, overSla: false });
    expect(state?.review?.waitingMinutes).toBeUndefined();
    expect(state?.caveats.join(" ")).toContain("submission time");
  });

  it("an agent that is not awaiting review has no review block", async () => {
    const { svc } = service([agent("w1", { status: "working", currentTaskId: "42" })]);

    expect((await svc.getAgentState("w1"))?.review).toBeUndefined();
  });
});

describe("AgentQueryService.getAgentStateByName", () => {
  const owned = (id: string, name: string, runtime: Agent["runtime"], owner?: string) =>
    agent(id, { name, runtime, ...(owner ? { ownerPrincipal: owner } : {}) });

  it("finds the root agent by normalized name, with or without a runtime", async () => {
    const { svc } = service([
      owned("a1", "Coder One", "claude-code"),
      owned("a2", "Coder One", "codex"),
    ]);

    expect((await svc.getAgentStateByName("coder-one", "codex"))?.agent.id).toBe("a2");
    expect((await svc.getAgentStateByName("CODER ONE", "claude-code"))?.agent.id).toBe("a1");
    expect(await svc.getAgentStateByName("coder-one", "cursor")).toBeUndefined();
    expect(await svc.getAgentStateByName("nobody")).toBeUndefined();
  });

  it("does not find subagents by name", async () => {
    const { svc } = service([
      owned("boss", "boss", "claude-code"),
      agent("kid", { name: "helper", parentAgentId: "boss" }),
    ]);

    expect(await svc.getAgentStateByName("helper")).toBeUndefined();
  });

  it("with several owners the caller's own record wins, and a caveat says there were several", async () => {
    const { svc } = service([
      owned("a1", "worker", "claude-code", "alice"),
      owned("a2", "worker", "claude-code", "bob"),
    ]);

    const state = await svc.getAgentStateByName("worker", undefined, { ownerLogin: "bob" });

    expect(state?.agent.id).toBe("a2");
    expect(state?.caveats.join(" ")).toContain("2 agents are registered");
  });
});
