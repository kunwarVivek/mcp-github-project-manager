import { describe, expect, it, vi } from "vitest";
import type { Agent, BudgetStatus } from "../../../domain/agent-orchestration-types";
import { defaultOpsPolicyDocument } from "../../../domain/policy";
import type { GitHubRepositoryFactory } from "../../../infrastructure/github/GitHubRepositoryFactory";
import type { ProjectIssueItem } from "../../../infrastructure/github/repositories/GitHubProjectItemRepository";
import {
  AgentAssignmentService,
  type AssignmentCheckout,
} from "../../../services/agent/AgentAssignmentService";

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

function agent(id: string, over: Partial<Agent> = {}): Agent {
  return {
    id,
    name: `name-${id}`,
    role: "engineer",
    runtime: "claude-code",
    capabilities: ["backend"],
    status: "idle",
    registeredAt: minutesAgo(600),
    lastHeartbeat: minutesAgo(5),
    ...over,
  };
}

function issue(number: number, over: Partial<ProjectIssueItem> = {}): ProjectIssueItem {
  return {
    itemId: `item-${number}`,
    number,
    title: `Issue ${number}`,
    state: "OPEN",
    body: "",
    labels: ["backend"],
    ...over,
  };
}

function setup(agents: Agent[], items: ProjectIssueItem[], budgets: Record<string, boolean> = {}) {
  const checkout: AssignmentCheckout = {
    checkoutTask: vi.fn(async (_id, o) => ({
      success: true,
      message: "ok",
      issueNumber: o.issueNumber,
    })),
    reclaimStaleTasks: vi.fn(async () => ({ reclaimed: 0, details: [] })),
  };
  const factory = {
    createProjectItemRepository: () => ({ listAllIssueItems: async () => items }),
  } as unknown as GitHubRepositoryFactory;
  const service = new AgentAssignmentService(
    factory,
    { listAgents: async () => agents },
    {
      getBudgetStatus: async (id: string) =>
        ({ isExhausted: budgets[id] ?? false, usagePercent: 0 }) as BudgetStatus,
    },
    checkout
  );
  return { service, checkout };
}

describe("AgentAssignmentService.smartAssign", () => {
  it("reports a task with only a native open blocker as blocked and never assigns it", async () => {
    const { service, checkout } = setup(
      [agent("a")],
      [
        issue(1),
        issue(2, {
          body: "no text reference",
          blockedBy: { nodes: [{ number: 1, state: "OPEN" }] },
        }),
      ]
    );

    const result = await service.smartAssign({ projectId: "p", dryRun: true });

    expect(result.skippedIssues).toEqual([
      expect.objectContaining({ issueNumber: 2, reason: "blocked" }),
    ]);
    expect(result.assignments.map((x) => x.issueNumber)).toEqual([1]);
    expect(checkout.checkoutTask).not.toHaveBeenCalled();
  });

  it("never offers an issue another agent already claimed", async () => {
    const { service, checkout } = setup(
      [agent("a")],
      [issue(1, { claimedBy: "other" }), issue(2, { agentStatus: "in_progress" }), issue(3)]
    );

    const result = await service.smartAssign({ projectId: "p" });

    expect(result.assignments.map((a) => a.issueNumber)).toEqual([3]);
    expect(result.totalClaimedIssues).toBe(2);
    expect(checkout.checkoutTask).toHaveBeenCalledTimes(1);
  });

  it("smart_assign does not hand a task held for its author's rework to another agent", async () => {
    const author = agent("a", {
      status: "working",
      reworkReservation: { taskId: "5", until: new Date(Date.now() + 30 * 60_000).toISOString() },
    });
    const { service, checkout } = setup(
      [author, agent("b")],
      [issue(5, { labels: ["backend", "urgent"] }), issue(6, { labels: [] })]
    );

    const result = await service.smartAssign({ projectId: "p" });

    expect(checkout.checkoutTask).not.toHaveBeenCalledWith(
      "b",
      expect.objectContaining({ issueNumber: 5 })
    );
    expect(result.assignments.map((a) => a.issueNumber)).toEqual([6]);
  });

  it("tells the orchestrator why each agent was passed over", async () => {
    const { service } = setup(
      [
        agent("busy", { status: "working" }),
        agent("old", { lastHeartbeat: minutesAgo(120) }),
        agent("broke"),
      ],
      [issue(1)],
      { broke: true }
    );

    const result = await service.smartAssign({ projectId: "p" });

    expect(result.success).toBe(false);
    const reasons = Object.fromEntries(result.skippedAgents.map((s) => [s.agentId, s.reason]));
    expect(reasons).toEqual({
      busy: "not_idle",
      old: "stale",
      broke: "budget_exhausted",
    });
  });

  it("offers an urgent unlabelled issue, and ranks it above routine work the agent fits", async () => {
    const { service } = setup(
      [agent("a", { role: "pm", capabilities: ["design"] })],
      [issue(1, { labels: ["docs"] }), issue(2, { labels: ["P0"] })]
    );

    const result = await service.smartAssign({ projectId: "p", dryRun: true });

    expect(result.assignments).toEqual([
      expect.objectContaining({ issueNumber: 2, reason: expect.stringContaining("priority") }),
    ]);
  });

  it("an agent without capabilities still gets work: unmatched issues are low-ranked, not dropped", async () => {
    const { service } = setup(
      [agent("a", { role: "pm", capabilities: [] })],
      [issue(1, { labels: ["docs"] }), issue(2, { labels: ["P3"] })]
    );

    const result = await service.smartAssign({ projectId: "p", dryRun: true });

    expect(result.assignments.map((a) => a.issueNumber)).toEqual([2]);
    expect(result.skippedAgents).toEqual([]);
  });

  it("with no priority and no fit, an agent is still offered the unclaimed work", async () => {
    const { service } = setup(
      [agent("a", { role: "pm", capabilities: [] })],
      [issue(1, { labels: ["docs"] })]
    );

    const result = await service.smartAssign({ projectId: "p", dryRun: true });

    expect(result.assignments.map((a) => a.issueNumber)).toEqual([1]);
  });

  it("a priority label breaks ties between equally fitting issues", async () => {
    const { service } = setup(
      [agent("a")],
      [issue(1, { labels: ["backend"] }), issue(2, { labels: ["backend", "priority:high"] })]
    );

    const result = await service.smartAssign({ projectId: "p", dryRun: true });

    expect(result.assignments.map((a) => a.issueNumber)).toEqual([2]);
  });

  it("falls through to the next-best issue when the best one cannot be checked out", async () => {
    const { service, checkout } = setup(
      [agent("a")],
      [issue(1, { title: "backend backend", labels: ["backend"] }), issue(2)]
    );
    (checkout.checkoutTask as ReturnType<typeof vi.fn>).mockImplementation(async (_id, o) =>
      o.issueNumber === 1
        ? { success: false, message: "claimed concurrently" }
        : { success: true, message: "ok" }
    );

    const result = await service.smartAssign({ projectId: "p" });

    expect(result.assignments.map((a) => a.issueNumber)).toEqual([2]);
  });

  it("reports a checkout failure instead of swallowing it", async () => {
    const { service, checkout } = setup([agent("a")], [issue(1)]);
    (checkout.checkoutTask as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("boom"));

    const result = await service.smartAssign({ projectId: "p" });

    expect(result.skippedAgents).toEqual([
      expect.objectContaining({
        agentId: "a",
        reason: "checkout_failed",
        detail: expect.stringContaining("boom"),
      }),
    ]);
  });

  it("dry run plans assignments without claiming anything", async () => {
    const { service, checkout } = setup([agent("a")], [issue(1)]);

    const result = await service.smartAssign({ projectId: "p", dryRun: true });

    expect(result.assignments).toHaveLength(1);
    expect(result.totalAssigned).toBe(0);
    expect(checkout.checkoutTask).not.toHaveBeenCalled();
  });
});

describe("AgentAssignmentService.rebalance", () => {
  it("dry run asks reclaim for a preview, offers the freed issue, and claims nothing", async () => {
    const holder = agent("holder", {
      status: "working",
      currentTaskId: "5",
      lastHeartbeat: minutesAgo(120),
    });
    const { service, checkout } = setup(
      [holder, agent("free")],
      [issue(5, { claimedBy: "holder", agentStatus: "in_progress" })]
    );
    (checkout.reclaimStaleTasks as ReturnType<typeof vi.fn>).mockResolvedValue({
      reclaimed: 0,
      details: [{ agentId: "holder", taskId: "5" }],
    });

    const result = await service.rebalance({ projectId: "p", staleAfterMinutes: 30, dryRun: true });

    expect(checkout.reclaimStaleTasks).toHaveBeenCalledWith(30, { dryRun: true });
    expect(result.reclaimedTasks).toEqual([{ agentId: "holder", taskId: "5" }]);
    expect(result.assignments.map((a) => [a.agentId, a.issueNumber])).toEqual([["free", 5]]);
    expect(checkout.checkoutTask).not.toHaveBeenCalled();
  });

  it("passes the stale window to reclaim and assignment alike", async () => {
    // Idle agent beat 45 min ago: fresh under a 60 min window, stale under 30.
    const { service, checkout } = setup(
      [agent("a", { lastHeartbeat: minutesAgo(45) })],
      [issue(1)]
    );

    const result = await service.rebalance({ projectId: "p", staleAfterMinutes: 60 });

    expect(checkout.reclaimStaleTasks).toHaveBeenCalledWith(60, { dryRun: false });
    expect(result.assigned).toBe(1);
  });

  it("judges each idle agent by its role's limit in the team policy when no flat limit is given", async () => {
    // Both agents were last heard from 45 min ago. The policy lets a pm be silent
    // for 120 min; an engineer keeps the 30 min default.
    const checkout: AssignmentCheckout = {
      checkoutTask: vi.fn(async (_id, o) => ({
        success: true,
        message: "ok",
        issueNumber: o.issueNumber,
      })),
      reclaimStaleTasks: vi.fn(async () => ({ reclaimed: 0, details: [] })),
    };
    const quiet = [
      agent("orch", { role: "pm", lastHeartbeat: minutesAgo(45) }),
      agent("eng", { role: "engineer", lastHeartbeat: minutesAgo(45) }),
    ];
    const policy = {
      get: async () => ({
        ...defaultOpsPolicyDocument(new Date()),
        stale: { defaultMinutes: 30, perRole: { pm: 120 } },
      }),
    };
    const service = new AgentAssignmentService(
      {
        createProjectItemRepository: () => ({
          listAllIssueItems: async () => [issue(1), issue(2)],
        }),
      } as unknown as GitHubRepositoryFactory,
      { listAgents: async () => quiet },
      { getBudgetStatus: async () => ({ isExhausted: false, usagePercent: 0 }) as BudgetStatus },
      checkout,
      policy
    );

    const result = await service.rebalance({ projectId: "p", dryRun: true });

    expect(result.assignments.map((a) => a.agentId)).toEqual(["orch"]);
    expect(result.skippedAgents).toEqual([
      expect.objectContaining({ agentId: "eng", reason: "stale" }),
    ]);
    // The reclaim stage is not handed a flat limit either: it resolves roles itself.
    expect(checkout.reclaimStaleTasks).toHaveBeenCalledWith(undefined, { dryRun: true });
  });

  it("does not report success when the assignment stage failed", async () => {
    const { checkout } = setup([agent("a")], [issue(1)]);
    (checkout.reclaimStaleTasks as ReturnType<typeof vi.fn>).mockResolvedValue({
      reclaimed: 1,
      details: [{ agentId: "x", taskId: "9" }],
    });
    const failing = new AgentAssignmentService(
      {
        createProjectItemRepository: () => ({
          listAllIssueItems: async () => {
            throw new Error("graphql down");
          },
        }),
      } as unknown as GitHubRepositoryFactory,
      { listAgents: async () => [agent("a")] },
      { getBudgetStatus: async () => ({ isExhausted: false, usagePercent: 0 }) as BudgetStatus },
      checkout
    );

    const result = await failing.rebalance({ projectId: "p" });

    expect(result.reclaimed).toBe(1);
    expect(result.success).toBe(false);
    expect(result.stageErrors).toEqual([{ stage: "assign", error: "graphql down" }]);
  });
});
