import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { Agent } from "../../../../../../domain/agent-orchestration-types";
import {
  type ActionOutcome,
  type ListResult,
  listResultViolations,
  type NextAction,
} from "../../../../../../domain/contract";
import { ProjectSnapshotSchema } from "../../../../../../domain/insights/snapshot";
import { runAsCaller } from "../../../../../../infrastructure/mcp/caller-context";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeAgentManage as executeAgentManageRaw } from "../../../../../../infrastructure/tools/compound/tools/agent_manage/executor";
import { agentManageTool } from "../../../../../../infrastructure/tools/compound/tools/agent_manage/schema";
import { agentWorkTool } from "../../../../../../infrastructure/tools/compound/tools/agent_work/schema";
import { BriefService } from "../../../../../../services/briefs/BriefService";
import { conforming } from "../../../../../helpers/conformingExecutor";
import { InMemoryAgentStore } from "../../../../../helpers/InMemoryAgentStore";

const executeAgentManage = conforming(agentManageTool, executeAgentManageRaw);

const holder = vi.hoisted(() => ({
  store: undefined as unknown,
  checkout: undefined as unknown,
  briefs: undefined as unknown,
}));

vi.mock("../../../../../../infrastructure/tools/shared-services", async () => {
  const { buildAgentQueryService, buildCopilotWorkerService } = await import(
    "../../../../../../infrastructure/agent/agent-services"
  );
  const { createGitHubFactory } = await import(
    "../../../../../../infrastructure/tools/tool-factory"
  );
  return {
    getSharedAgentStore: () => holder.store,
    getAgentQueryService: () =>
      buildAgentQueryService(createGitHubFactory(), holder.store as never),
    getCopilotWorkerService: () =>
      buildCopilotWorkerService(createGitHubFactory(), holder.store as never),
  };
});
vi.mock("../../../../../../infrastructure/tools/tool-factory", () => ({
  createGitHubFactory: () => ({}),
}));
vi.mock("../../../../../../infrastructure/tools/compound/shared/services", () => ({
  getPMS: () => ({}),
  getBriefService: () => holder.briefs,
}));
vi.mock("../../../../../../services/agent/AgentContextService", () => ({
  AgentContextService: vi.fn(function () {
    return {};
  }),
}));
vi.mock("../../../../../../services/agent/TaskCheckoutService", () => ({
  TaskCheckoutService: vi.fn(function () {
    return holder.checkout;
  }),
}));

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

/** A store whose removal cascades to subagents and can be made to fail for chosen ids. */
function registry(agents: Agent[], failFor: string[] = []) {
  const store = new InMemoryAgentStore(agents);
  return Object.assign(store, {
    removeAgentCascade: async (id: string) => {
      if (failFor.includes(id)) throw new Error("412 registry changed");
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

/** Every recommended call must be accepted by the tool it names. */
function expectCallable(actions: NextAction[]) {
  for (const next of actions) {
    const tool = next.tool === "agent_work" ? agentWorkTool : agentManageTool;
    expect(["agent_work", "agent_manage"]).toContain(next.tool);
    expect(tool.schema.safeParse(next.args).success, JSON.stringify(next.args)).toBe(true);
  }
}

const outcomeOf = async (args: Parameters<typeof executeAgentManage>[0]) =>
  (await executeAgentManage(args)) as ActionOutcome<Record<string, unknown>>;

const listArgs = { limit: 3, view: "summary" as const };

describe("agent_manage list", () => {
  beforeEach(() => {
    holder.store = registry(
      Array.from({ length: 7 }, (_, i) =>
        agent(`a${i + 1}`, i === 0 ? { status: "working", currentTaskId: "42" } : {})
      )
    );
  });

  it("returns every agent exactly once by following nextCursor, in the summary view by default", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (await executeAgentManage({
        action: "list",
        ...listArgs,
        cursor,
      })) as ListResult<Record<string, unknown>>;
      expect(listResultViolations(page)).toEqual([]);
      expect(page.view).toBe("summary");
      for (const item of page.items) {
        expect(item).not.toHaveProperty("capabilities");
        seen.push(item.id as string);
      }
      cursor = page.pageInfo.nextCursor;
    } while (cursor);

    expect(seen).toEqual(["a1", "a2", "a3", "a4", "a5", "a6", "a7"]);
  });

  it("shows the held task in the summary and the full record in the detail view", async () => {
    const summary = (await executeAgentManage({ action: "list", ...listArgs })) as ListResult<
      Record<string, unknown>
    >;
    expect(summary.items[0]).toMatchObject({ id: "a1", taskId: "42", status: "working" });

    const detail = (await executeAgentManage({
      action: "list",
      limit: 1,
      view: "detail",
    })) as ListResult<Agent>;
    expect(detail.view).toBe("detail");
    expect(detail.items[0].capabilities).toEqual([]);
  });
});

describe("agent_manage deregister", () => {
  it("refuses an agent that holds a claim with ok:false, a failure per blocker and a way forward", async () => {
    holder.store = registry([agent("boss", { status: "working", currentTaskId: "42" })]);

    const outcome = await outcomeOf({ action: "deregister", agentId: "boss" });

    expect(outcome).toMatchObject({
      ok: false,
      code: "AGENT_HOLDS_CLAIM",
      failures: [{ target: "boss", reason: "holds_claim" }],
    });
    expect(outcome.nextActions.map((n) => n.args)).toEqual([
      { action: "get_my_state", agentId: "boss" },
    ]);
    expectCallable(outcome.nextActions);
    expect((holder.store as InMemoryAgentStore).agents.has("boss")).toBe(true);
  });

  it("a dry run recommends the real removal; the real removal recommends confirming the registry", async () => {
    holder.store = registry([agent("idle1"), agent("kid", { parentAgentId: "idle1" })]);

    const preview = await outcomeOf({ action: "deregister", agentId: "idle1", dryRun: true });
    expect(preview.ok).toBe(true);
    expect(preview.data).toMatchObject({ dryRun: true, removed: ["idle1", "kid"] });
    expect(preview.nextActions.map((n) => n.args)).toEqual([
      { action: "deregister", agentId: "idle1" },
    ]);
    expect((holder.store as InMemoryAgentStore).agents.size).toBe(2);

    const done = await outcomeOf({ action: "deregister", agentId: "idle1" });
    expect(done.ok).toBe(true);
    expect((holder.store as InMemoryAgentStore).agents.size).toBe(0);
    expectCallable([...preview.nextActions, ...done.nextActions]);
  });
});

describe("agent_manage budgets", () => {
  beforeEach(() => {
    holder.store = registry([agent("w1", { budget: undefined })]);
  });

  it("set_budget keeps the hard stop the operator chose when only the total is raised later", async () => {
    await executeAgentManage({
      action: "set_budget",
      agentId: "w1",
      totalTokens: 1000,
      hardStop: false,
    });
    const raised = await outcomeOf({ action: "set_budget", agentId: "w1", totalTokens: 5000 });

    expect(raised.ok).toBe(true);
    expect(raised.data).toMatchObject({ totalTokens: 5000 });
    expect(((holder.store as InMemoryAgentStore).agents.get("w1") as Agent).budget?.hardStop).toBe(
      false
    );
  });

  it("set_budget is refused for a remote worker principal and changes nothing (AG-08)", async () => {
    const refused = await runAsCaller("worker-principal", () =>
      outcomeOf({ action: "set_budget", agentId: "w1", totalTokens: 9_999_999 })
    );

    expect(refused).toMatchObject({ ok: false, code: "PolicyDenied" });
    expect(((holder.store as InMemoryAgentStore).agents.get("w1") as Agent).budget).toBeUndefined();
  });

  it("set_budget is open to stdio (the operator)", async () => {
    const ok = await outcomeOf({ action: "set_budget", agentId: "w1", totalTokens: 100 });

    expect(ok.ok).toBe(true);
  });

  it("an unknown agent is AGENT_NOT_FOUND for get_budget, set_budget and record_usage", async () => {
    for (const args of [
      { action: "get_budget", agentId: "ghost" },
      { action: "set_budget", agentId: "ghost", totalTokens: 10 },
      { action: "record_usage", agentId: "ghost", tokensUsed: 5 },
    ] as const) {
      expect(await outcomeOf(args), args.action).toMatchObject({
        ok: false,
        code: "AGENT_NOT_FOUND",
      });
    }
  });

  it("reported usage that exhausts the budget tells the agent to release its task", async () => {
    holder.store = registry([
      agent("w1", {
        status: "working",
        currentTaskId: "42",
        budget: {
          totalTokens: 100,
          meteredTokens: 0,
          reportedTokens: 0,
          usedTokens: 0,
          warningFraction: 0.8,
          hardStop: true,
        },
      }),
    ]);

    const outcome = await outcomeOf({ action: "record_usage", agentId: "w1", tokensUsed: 100 });

    expect(outcome.ok).toBe(true);
    expect(outcome.data).toMatchObject({ isExhausted: true });
    expect(outcome.nextActions.map((n) => n.args.action)).toEqual(["release_task"]);
    expectCallable(outcome.nextActions);
  });
});

describe("agent_manage reclaim_stale and cleanup_registry", () => {
  beforeEach(() => {
    // Staleness is judged against the clock: pin it to the fixtures' NOW.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    holder.checkout = { reclaimStaleTasks: vi.fn() };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reclaim whose board claim could not be cleared is ok:false with the failing agent/task", async () => {
    (holder.checkout as { reclaimStaleTasks: Mock }).reclaimStaleTasks.mockResolvedValue({
      reclaimed: 2,
      dryRun: false,
      details: [],
      failures: [{ agentId: "w1", taskId: "42", reason: "board claim not cleared: 502" }],
    });

    const outcome = await outcomeOf({ action: "reclaim_stale", staleAfterMinutes: 30 });

    expect(outcome).toMatchObject({
      ok: false,
      code: "RECLAIM_PARTIAL",
      failures: [{ target: "w1/42", reason: "board claim not cleared: 502" }],
    });
    // The two reclaimed claims are still reported: a partial failure never hides what was done.
    expect(outcome.data).toMatchObject({ reclaimed: 2 });
  });

  it("a reclaim preview that found stale claims recommends the real run with the same threshold", async () => {
    (holder.checkout as { reclaimStaleTasks: Mock }).reclaimStaleTasks.mockResolvedValue({
      reclaimed: 0,
      dryRun: true,
      details: [{ agentId: "w1", taskId: "42", heartbeatAgeMinutes: 90 }],
      failures: [],
    });

    const outcome = await outcomeOf({
      action: "reclaim_stale",
      staleAfterMinutes: 45,
      dryRun: true,
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.nextActions.map((n) => n.args)).toEqual([
      { action: "reclaim_stale", staleAfterMinutes: 45 },
    ]);
    expectCallable(outcome.nextActions);
  });

  it("reclaim without a threshold leaves each agent's limit to the team policy, and agentIds narrows the sweep", async () => {
    const reclaim = (holder.checkout as { reclaimStaleTasks: Mock }).reclaimStaleTasks;
    reclaim.mockResolvedValue({ reclaimed: 0, dryRun: false, details: [], failures: [] });

    await outcomeOf({ action: "reclaim_stale", agentIds: ["w1"] });

    expect(reclaim).toHaveBeenCalledWith(undefined, {
      dryRun: undefined,
      scope: { agentIds: ["w1"] },
    });
  });

  it("a reclaim preview of chosen agents recommends the real run for the same agents", async () => {
    (holder.checkout as { reclaimStaleTasks: Mock }).reclaimStaleTasks.mockResolvedValue({
      reclaimed: 0,
      dryRun: true,
      details: [{ agentId: "w1", taskId: "42", heartbeatAgeMinutes: 90, staleAfterMinutes: 30 }],
      failures: [],
    });

    const outcome = await outcomeOf({ action: "reclaim_stale", agentIds: ["w1"], dryRun: true });

    expect(outcome.nextActions.map((n) => n.args)).toEqual([
      { action: "reclaim_stale", agentIds: ["w1"] },
    ]);
    expectCallable(outcome.nextActions);
  });

  it("cleanup reports a record it could not remove as a failure and still lists what it removed", async () => {
    holder.store = registry(
      [
        agent("dead1", { lastHeartbeat: minutesAgo(900) }),
        agent("dead2", { lastHeartbeat: minutesAgo(900) }),
        agent("alive", { lastHeartbeat: minutesAgo(1) }),
      ],
      ["dead2"]
    );

    const preview = await outcomeOf({
      action: "cleanup_registry",
      staleAfterMinutes: 30,
      dryRun: true,
    });
    expect(preview.data).toMatchObject({ wouldRemove: 2 });
    expect(preview.nextActions.map((n) => n.args)).toEqual([
      { action: "cleanup_registry", staleAfterMinutes: 30 },
    ]);

    const outcome = await outcomeOf({ action: "cleanup_registry", staleAfterMinutes: 30 });

    expect(outcome).toMatchObject({
      ok: false,
      code: "CLEANUP_PARTIAL",
      failures: [{ target: "dead2" }],
    });
    expect(outcome.data).toMatchObject({ cleaned: 1 });
    expect((holder.store as InMemoryAgentStore).agents.has("alive")).toBe(true);
  });
});

describe("agent_manage attention and fleet_budget", () => {
  beforeEach(() => {
    const snapshot = ProjectSnapshotSchema.parse({
      meta: {
        projectId: "PVT_1",
        title: "P",
        repo: { owner: "o", repo: "r" },
        takenAt: NOW.toISOString(),
        graphqlCost: 3,
        pages: 1,
        truncation: { notes: [] },
        totals: { items: 0, pullRequests: 0, milestones: 0 },
      },
      items: [],
      milestones: [],
      iterations: [],
      pullRequests: [],
      platform: { claimDrift: {} },
      agents: [
        {
          id: "stale1",
          name: "stale1",
          status: "working",
          currentTaskId: "5",
          lastHeartbeat: minutesAgo(90),
        },
        {
          id: "spent",
          name: "spent",
          status: "budget_exhausted",
          budget: { used: 100, total: 100 },
        },
      ],
    });
    holder.briefs = new BriefService({ snapshots: { take: async () => snapshot }, now: () => NOW });
  });

  it("attention names the agents that need a human, worst first, and every recommended call is callable", async () => {
    const brief = (await executeAgentManage({
      action: "attention",
      projectId: "PVT_1",
      limit: 5,
      view: "detail",
    })) as {
      swarm: { attention: { items: Array<{ agentId: string; reason: string }> } };
      nextActions: NextAction[];
    };

    expect(brief.swarm.attention.items.map((a) => `${a.agentId}:${a.reason}`)).toEqual([
      "spent:budget_exhausted",
      "stale1:stale",
    ]);
    expect(brief.nextActions.length).toBeGreaterThan(0);
    expectCallable(brief.nextActions);
  });

  it("fleet_budget rolls burn up to budget owners and points at the exhausted one", async () => {
    const brief = (await executeAgentManage({ action: "fleet_budget", projectId: "PVT_1" })) as {
      fleet: { owners: Array<{ agentId: string; state: string }> };
      nextActions: NextAction[];
    };

    expect(brief.fleet.owners).toMatchObject([{ agentId: "spent", state: "exhausted" }]);
    expect(brief.nextActions.map((n) => n.args)).toEqual([
      { action: "get_budget", agentId: "spent" },
    ]);
    expectCallable(brief.nextActions);
  });
});

describe("agent_manage input contract", () => {
  it("names the missing required parameter and the unknown one", () => {
    expect(
      explainInvalidCall(agentManageTool, { action: "assign_task", projectId: "P", agentId: "a1" })
    ).toMatch(/Missing required parameter 'taskId'/);
    // projectId may be omitted: the server's PROJECT_ID fills it in
    expect(
      explainInvalidCall(agentManageTool, { action: "assign_task", agentId: "a1", taskId: "42" })
    ).toBeUndefined();
    expect(
      explainInvalidCall(agentManageTool, { action: "deregister", agentId: "a1", force: true })
    ).toMatch(/Unknown parameter 'force'.*agentId, dryRun/);
    expect(
      explainInvalidCall(agentManageTool, {
        action: "decompose_task",
        projectId: "P",
        taskId: "issue-4",
        subtasks: [{ title: "t", description: "d" }],
      })
    ).toMatch(/digit string/);
  });

  it("declares destructive actions as such so read-only mode and approvals can see them", () => {
    const effects = Object.fromEntries(agentManageTool.specs.map((s) => [s.name, s.effect]));
    expect(effects).toMatchObject({
      deregister: "destructive",
      cleanup_registry: "destructive",
      list: "read",
      attention: "read",
      fleet_budget: "read",
      set_budget: "write",
    });
  });
});
