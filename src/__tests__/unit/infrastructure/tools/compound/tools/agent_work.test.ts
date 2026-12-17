import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { Agent } from "../../../../../../domain/agent-orchestration-types";
import type { ActionOutcome, NextAction } from "../../../../../../domain/contract";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeAgentWork as executeAgentWorkRaw } from "../../../../../../infrastructure/tools/compound/tools/agent_work/executor";
import {
  AGENT_WORK_REFUSAL_CODES,
  nextActionsForState,
  recoveryActions,
} from "../../../../../../infrastructure/tools/compound/tools/agent_work/next-actions";
import { agentWorkTool } from "../../../../../../infrastructure/tools/compound/tools/agent_work/schema";
import { discoverToolsSchema } from "../../../../../../infrastructure/tools/compound/tools/discover_tools/schema";
import { insightsTool } from "../../../../../../infrastructure/tools/compound/tools/insights/schema";
import type { AgentState } from "../../../../../../services/agent/AgentQueryService";
import { conforming } from "../../../../../helpers/conformingExecutor";
import { InMemoryAgentStore } from "../../../../../helpers/InMemoryAgentStore";

const executeAgentWork = conforming(agentWorkTool, executeAgentWorkRaw);

const holder = vi.hoisted(() => ({
  store: undefined as unknown,
  checkout: undefined as unknown,
  /** The server's `PROJECT_ID`. */
  defaultProject: "P1" as string | undefined,
  /** What `check_work_status` reads from GitHub. */
  workStatus: {} as Record<string, unknown>,
  /** Projects whose cached insights snapshot was dropped (undefined = all). */
  invalidations: [] as Array<string | undefined>,
}));

vi.mock("../../../../../../infrastructure/tools/compound/shared/services", () => ({
  getSnapshotService: () => ({
    invalidate: (projectId?: string) => holder.invalidations.push(projectId),
  }),
}));

vi.mock(
  "../../../../../../infrastructure/tools/compound/tools/agent_work/check-work-status",
  () => ({
    executeCheckWorkStatus: async () => ({ structuredContent: holder.workStatus }),
  })
);

vi.mock("../../../../../../services/project/default-project", () => ({
  defaultProjectId: () => holder.defaultProject,
  resolveProjectId: (requested?: string) => requested || holder.defaultProject,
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

type Checkout = Record<string, Mock>;

beforeEach(() => {
  holder.defaultProject = "P1";
  holder.invalidations = [];
});

const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
  id,
  name: id,
  role: "engineer",
  runtime: "claude-code",
  capabilities: [],
  status: "idle",
  registeredAt: "2026-12-07T00:00:00Z",
  ...over,
});

/** What a caller (or its MCP client) observes: every recommended call must be accepted by the tool it names. */
function expectCallable(actions: NextAction[]) {
  for (const next of actions) {
    expect(next.tool).toMatch(/^agent_(work|manage)$/);
    if (next.tool === "agent_work") {
      expect(agentWorkTool.schema.safeParse(next.args).success, JSON.stringify(next.args)).toBe(
        true
      );
    }
  }
}

const outcomeOf = async (args: Parameters<typeof executeAgentWork>[0]) =>
  (await executeAgentWork(args)) as ActionOutcome<Record<string, unknown>>;

describe("agent_work lifecycle outcomes", () => {
  let checkout: Checkout;

  beforeEach(() => {
    checkout = {
      checkoutTask: vi.fn(),
      releaseTask: vi.fn(),
      completeTask: vi.fn(),
      processHeartbeat: vi.fn(),
      submitForReview: vi.fn(),
      approveTask: vi.fn(),
      rejectTask: vi.fn(),
    };
    holder.checkout = checkout;
    holder.store = new InMemoryAgentStore();
  });

  it("checkout hands the worker the next two calls: read the handoff, then heartbeat on the claimed task", async () => {
    checkout.checkoutTask.mockResolvedValue({
      success: true,
      issueNumber: 42,
      issueTitle: "Add login",
      message: "Checked out issue #42",
    });

    const outcome = await outcomeOf({
      action: "checkout_task",
      agentId: "w1",
      projectId: "P1",
      strategy: "highest_priority",
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.data).toMatchObject({ issueNumber: 42 });
    expect(outcome.nextActions.map((n) => n.args)).toEqual([
      { action: "get_handoff_context", taskId: "42" },
      { action: "heartbeat", agentId: "w1", status: "working", taskId: "42" },
    ]);
    expectCallable(outcome.nextActions);
    expect(outputOf("checkout_task").safeParse(outcome).success).toBe(true);
  });

  it("a claim change drops the cached insights snapshot so the next read is fresh; a read does not", async () => {
    checkout.checkoutTask.mockResolvedValue({ success: true, issueNumber: 42, message: "ok" });
    checkout.releaseTask.mockResolvedValue({ success: true, message: "released" });

    await outcomeOf({
      action: "checkout_task",
      agentId: "w1",
      projectId: "P1",
      strategy: "highest_priority",
    });
    await outcomeOf({ action: "release_task", agentId: "w1", taskId: "42" });
    expect(holder.invalidations).toHaveLength(2);

    holder.invalidations = [];
    await outcomeOf({ action: "get_my_state", agentId: "w1", staleAfterMinutes: 30 });
    expect(holder.invalidations).toHaveLength(0);
  });

  it("a refusal is ok:false with its stable code and the message, not an exception", async () => {
    checkout.checkoutTask.mockResolvedValue({
      success: false,
      code: "NO_TASK_AVAILABLE",
      message: "No unclaimed tasks available",
    });

    const outcome = await outcomeOf({
      action: "checkout_task",
      agentId: "w1",
      projectId: "P1",
      strategy: "highest_priority",
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("NO_TASK_AVAILABLE");
    expect(outcome.data).toMatchObject({ message: "No unclaimed tasks available" });
  });

  it("a lost claim on heartbeat is reported as ok:false CLAIM_LOST and points at get_my_state", async () => {
    checkout.processHeartbeat.mockResolvedValue({
      success: false,
      code: "CLAIM_LOST",
      message: "Task 7 is no longer claimed by w1",
    });

    const outcome = await outcomeOf({
      action: "heartbeat",
      agentId: "w1",
      status: "working",
      taskId: "7",
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("CLAIM_LOST");
    expect(outcome.nextActions.map((n) => n.args)).toEqual([
      { action: "get_my_state", agentId: "w1" },
    ]);
    expectCallable(outcome.nextActions);
  });

  it("releasing a task the agent does not own is refused with NOT_TASK_OWNER", async () => {
    checkout.releaseTask.mockResolvedValue({
      success: false,
      code: "NOT_TASK_OWNER",
      message: "Agent w1 does not own task 9",
    });

    const outcome = await outcomeOf({ action: "release_task", agentId: "w1", taskId: "9" });

    expect(outcome).toMatchObject({ ok: false, code: "NOT_TASK_OWNER" });
  });

  it("completing with an auto-claimed next task recommends starting it; without one, claiming", async () => {
    checkout.completeTask.mockResolvedValueOnce({
      success: true,
      message: "done",
      nextTask: { success: true, issueNumber: 43, message: "Checked out issue #43" },
    });
    const withNext = await outcomeOf({
      action: "complete_task",
      agentId: "w1",
      taskId: "42",
      summary: "Shipped",
      closeIssue: true,
      autoCheckoutNext: true,
    });
    expect(withNext.nextActions.map((n) => n.args)).toEqual([
      { action: "get_handoff_context", taskId: "43" },
      { action: "heartbeat", agentId: "w1", status: "working", taskId: "43" },
    ]);

    checkout.completeTask.mockResolvedValueOnce({ success: true, message: "done" });
    const withoutNext = await outcomeOf({
      action: "complete_task",
      agentId: "w1",
      taskId: "42",
      summary: "Shipped",
      closeIssue: true,
      autoCheckoutNext: true,
    });
    expect(withoutNext.nextActions.map((n) => n.args)).toEqual([
      { action: "checkout_task", agentId: "w1" },
    ]);
    expectCallable([...withNext.nextActions, ...withoutNext.nextActions]);
  });

  it("submitting for review tells the submitter to wait and where to look", async () => {
    checkout.submitForReview.mockResolvedValue({ success: true, message: "Task 42 submitted" });

    const outcome = await outcomeOf({ action: "submit_for_review", agentId: "w1", taskId: "42" });

    expect(outcome.ok).toBe(true);
    expect(outcome.nextActions.map((n) => n.args)).toEqual([
      { action: "check_work_status", taskId: "42" },
      { action: "get_my_state", agentId: "w1" },
    ]);
    expectCallable(outcome.nextActions);
  });

  it("a rejection sends the submitter back to checkout (feedback returns as reworkFeedback) and the reviewer to the queue", async () => {
    checkout.rejectTask.mockResolvedValue({
      success: true,
      message: "Task 42 rejected",
      releasedAgentIds: ["w1"],
    });

    const outcome = await outcomeOf({
      action: "reject_task",
      reviewerId: "rev",
      taskId: "42",
      feedback: "Tests are red",
    });

    // The author is sent back to exactly the rejected task, not to whatever the pool offers next.
    expect(outcome.nextActions.map((n) => n.args)).toEqual([
      { action: "checkout_task", agentId: "w1", issueNumber: 42 },
      { action: "checkout_task", agentId: "rev", reviewQueue: true },
    ]);
    expectCallable(outcome.nextActions);
  });

  it("a rejection without feedback never reaches the service", () => {
    for (const feedback of [undefined, ""]) {
      const parsed = agentWorkTool.schema.safeParse({
        action: "reject_task",
        reviewerId: "rev",
        taskId: "42",
        ...(feedback === undefined ? {} : { feedback }),
      });
      expect(parsed.success).toBe(false);
    }
    expect(checkout.rejectTask).not.toHaveBeenCalled();
  });

  it("a heartbeat cannot claim needs_review: the only way into review is submit_for_review", () => {
    const parsed = agentWorkTool.schema.safeParse({
      action: "heartbeat",
      agentId: "w1",
      status: "needs_review",
    });

    expect(parsed.success).toBe(false);
    expect(
      agentWorkTool.schema.safeParse({ action: "heartbeat", agentId: "w1", status: "blocked" })
        .success
    ).toBe(true);
  });

  it("completing before approval is refused REVIEW_REQUIRED and points at submit_for_review for that task", async () => {
    checkout.completeTask.mockResolvedValue({
      success: false,
      code: "REVIEW_REQUIRED",
      message: "Task 42 cannot be completed directly",
    });

    const outcome = await outcomeOf({
      action: "complete_task",
      agentId: "w1",
      taskId: "42",
      summary: "done",
      closeIssue: true,
      autoCheckoutNext: true,
    });

    expect(outcome).toMatchObject({ ok: false, code: "REVIEW_REQUIRED" });
    expect(outcome.nextActions.map((n) => n.args)).toEqual([
      { action: "submit_for_review", agentId: "w1", taskId: "42" },
    ]);
    expectCallable(outcome.nextActions);
  });

  it("a submission whose PR does not close the issue is refused and points at submit_work_product for that task", async () => {
    checkout.submitForReview.mockResolvedValue({
      success: false,
      code: "PR_NOT_LINKED",
      message: "Pull request #9 does not reference issue #42",
    });

    const outcome = await outcomeOf({
      action: "submit_for_review",
      agentId: "w1",
      taskId: "42",
    });

    expect(outcome).toMatchObject({ ok: false, code: "PR_NOT_LINKED" });
    expect(outcome.nextActions).toEqual([
      expect.objectContaining({
        tool: "agent_work",
        args: expect.objectContaining({
          action: "submit_work_product",
          agentId: "w1",
          taskId: "42",
        }),
      }),
    ]);
  });

  it("a reviewer approving its own submission is refused with SELF_REVIEW", async () => {
    checkout.approveTask.mockResolvedValue({
      success: false,
      code: "SELF_REVIEW",
      message: "Agent rev submitted task 42 and cannot review its own work",
    });

    const outcome = await outcomeOf({ action: "approve_task", reviewerId: "rev", taskId: "42" });

    expect(outcome).toMatchObject({ ok: false, code: "SELF_REVIEW" });
  });

  it("a reviewer on an empty review queue is told to check its state and poll later, not left at a dead end", async () => {
    checkout.checkoutTask.mockResolvedValue({
      success: false,
      code: "NO_TASK_AVAILABLE",
      message: "No task is awaiting review",
    });

    const outcome = await outcomeOf({
      action: "checkout_task",
      agentId: "rev",
      projectId: "P1",
      reviewQueue: true,
      strategy: "highest_priority",
    });

    expect(outcome).toMatchObject({ ok: false, code: "NO_TASK_AVAILABLE" });
    expect(outcome.nextActions).toHaveLength(1);
    expect(outcome.nextActions[0]?.args).toEqual({ action: "get_my_state", agentId: "rev" });
    expect(outcome.nextActions[0]?.reason).toMatch(/awaiting review/);
    expectCallable(outcome.nextActions);
  });

  it("the next claim after a release names the project the task was on, when it is not the server default", async () => {
    checkout.releaseTask.mockResolvedValue({ success: true, message: "released", projectId: "P2" });

    const outcome = await outcomeOf({ action: "release_task", agentId: "w1", taskId: "42" });

    expect(outcome.nextActions.map((n) => n.args)).toEqual([
      { action: "checkout_task", agentId: "w1", projectId: "P2" },
    ]);
  });

  it("a submitter's release_task refusal names withdraw_submission as the one way out", async () => {
    checkout.releaseTask.mockResolvedValue({
      success: false,
      code: "CLAIM_HELD",
      message: "submitted for review",
    });

    const outcome = await outcomeOf({ action: "release_task", agentId: "w1", taskId: "42" });

    expect(outcome).toMatchObject({ ok: false, code: "CLAIM_HELD" });
    expect(outcome.nextActions[0]?.args).toEqual({
      action: "withdraw_submission",
      agentId: "w1",
      taskId: "42",
    });
  });

  it("the rework claim of a rejected task names the task's project", async () => {
    checkout.rejectTask.mockResolvedValue({
      success: true,
      message: "rejected",
      releasedAgentIds: ["w1"],
      projectId: "P2",
    });

    const outcome = await outcomeOf({
      action: "reject_task",
      reviewerId: "rev",
      taskId: "42",
      feedback: "Tests are red",
    });

    expect(outcome.nextActions.map((n) => n.args)).toEqual([
      { action: "checkout_task", agentId: "w1", projectId: "P2", issueNumber: 42 },
      { action: "checkout_task", agentId: "rev", projectId: "P2", reviewQueue: true },
    ]);
  });

  it("with no project known and no server default, the way forward is to pick a project", async () => {
    holder.defaultProject = undefined;
    checkout.releaseTask.mockResolvedValue({ success: true, message: "released" });

    const outcome = await outcomeOf({ action: "release_task", agentId: "w1", taskId: "42" });

    expect(outcome.nextActions).toHaveLength(1);
    expect(outcome.nextActions[0]).toMatchObject({ tool: "discover_tools" });
    expect(outcome.nextActions[0]?.args).toMatchObject({
      query: expect.stringContaining("project"),
    });
  });
});

describe("agent_work check_work_status without a PR", () => {
  beforeEach(() => {
    holder.workStatus = {
      taskId: "42",
      prState: "none",
      reviewStatus: "none",
      actionRequired:
        "No PR associated with this task. Submit a work product with a PR number first.",
    };
  });

  it("gives the holder's submit_work_product call for the task instead of an empty list", async () => {
    holder.store = new InMemoryAgentStore([
      agent("w1", { currentTaskId: "42", status: "working" }),
    ]);

    const outcome = await outcomeOf({ action: "check_work_status", taskId: "42" });

    expect(outcome.nextActions).toHaveLength(1);
    expect(outcome.nextActions[0]).toMatchObject({
      tool: "agent_work",
      args: { action: "submit_work_product", agentId: "w1", taskId: "42" },
    });
    expect(outcome.nextActions[0]?.reason).toMatch(/Closes #42/);
  });

  it("offers nothing when no agent holds the task (there is nobody to submit as)", async () => {
    holder.store = new InMemoryAgentStore([agent("w1")]);

    const outcome = await outcomeOf({ action: "check_work_status", taskId: "42" });

    expect(outcome.nextActions).toEqual([]);
    expect(outcome.data).toMatchObject({
      actionRequired: expect.stringContaining("No agent currently holds task 42"),
    });
  });
});

describe("agent_work register", () => {
  beforeEach(() => {
    holder.store = new InMemoryAgentStore([agent("boss")]);
    holder.checkout = {};
  });

  it("registers an agent and recommends its first checkout with the new id", async () => {
    const outcome = await outcomeOf({
      action: "register",
      name: "worker",
      role: "engineer",
      runtime: "claude-code",
      capabilities: [],
    });

    expect(outcome.ok).toBe(true);
    const created = outcome.data as unknown as Agent;
    expect((holder.store as InMemoryAgentStore).agents.has(created.id)).toBe(true);
    expect(outcome.nextActions.map((n) => n.args)).toEqual([
      { action: "checkout_task", agentId: created.id },
    ]);
  });

  it("with no server default project, every register outcome's nextActions are sendable calls", async () => {
    holder.defaultProject = undefined;
    const input = {
      action: "register",
      name: "sendable",
      role: "engineer",
      runtime: "claude-code",
      capabilities: [] as string[],
    } as const;
    const fresh = await outcomeOf(input);
    const resumed = await outcomeOf(input);
    const refused = await outcomeOf({ ...input, name: "kid", parentAgentId: "ghost" });

    for (const outcome of [fresh, resumed, refused]) {
      expect(outcome.nextActions.length).toBeGreaterThan(0);
      for (const next of outcome.nextActions) {
        // agent_work calls name their action; discover_tools has no action discriminator.
        if (next.tool === "agent_work") {
          expect(next.args.action, JSON.stringify(next)).toEqual(expect.any(String));
        }
      }
      expectSendable(outcome.nextActions);
    }
    expect(fresh.nextActions[0]).toMatchObject({ tool: "discover_tools" });
  });

  it("refuses a subagent of an unknown parent with PARENT_NOT_FOUND and creates nothing", async () => {
    const outcome = await outcomeOf({
      action: "register",
      name: "child",
      role: "engineer",
      runtime: "claude-code",
      capabilities: [],
      parentAgentId: "ghost",
    });

    expect(outcome).toMatchObject({ ok: false, code: "PARENT_NOT_FOUND" });
    expect((holder.store as InMemoryAgentStore).agents.size).toBe(1);
  });

  it("get_my_state of an unknown agent is ok:false AGENT_NOT_FOUND", async () => {
    const outcome = await outcomeOf({
      action: "get_my_state",
      agentId: "ghost",
      staleAfterMinutes: 30,
    });
    expect(outcome).toMatchObject({ ok: false, code: "AGENT_NOT_FOUND" });
  });
});

describe("agent_work input contract", () => {
  it("accepts only the issue number as a digit string for taskId", () => {
    for (const taskId of ["issue-42", "#42", "042", "", "4 2"]) {
      const message = explainInvalidCall(agentWorkTool, {
        action: "release_task",
        agentId: "w1",
        taskId,
      });
      expect(message, taskId).toMatch(/taskId/);
      expect(message, taskId).toMatch(/digit string/);
    }
    expect(
      agentWorkTool.schema.safeParse({ action: "release_task", agentId: "w1", taskId: "42" })
        .success
    ).toBe(true);
  });

  it("rejects an unknown parameter and names the valid ones", () => {
    const message = explainInvalidCall(agentWorkTool, {
      action: "check_work_status",
      taskId: "42",
      agentId: "w1",
    });
    expect(message).toMatch(/Unknown parameter 'agentId'/);
    expect(message).toMatch(/taskId, prNumber/);
  });
});

describe("agent_work get_my_state recommendations", () => {
  const state = (over: Partial<AgentState> = {}): AgentState => ({
    agent: {
      id: "w1",
      name: "w1",
      role: "engineer",
      runtime: "claude-code",
      status: "working",
      capabilities: [],
    },
    task: {
      taskId: "42",
      issueNumber: 42,
      title: "Add login",
      url: "https://x/42",
      issueState: "open",
    },
    budget: null,
    heartbeat: { staleAfterMinutes: 30, isStale: false, ageMinutes: 2 },
    caveats: [],
    ...over,
  });
  const calls = (s: AgentState) => nextActionsForState(s).map((n) => n.args);

  it("an idle agent without a task is told to claim one", () => {
    expect(calls(state({ task: null, agent: { ...state().agent, status: "idle" } }))).toEqual([
      { action: "checkout_task", agentId: "w1" },
    ]);
  });

  it("a working agent can beat, submit or give the task back; a stale one is told it will be reclaimed", () => {
    const fresh = nextActionsForState(state());
    expect(fresh.map((n) => n.args.action)).toEqual([
      "heartbeat",
      "submit_for_review",
      "release_task",
    ]);

    const stale = nextActionsForState(
      state({ heartbeat: { staleAfterMinutes: 30, isStale: true, ageMinutes: 45 } })
    );
    expect(stale[0].reason).toMatch(/45 min/);
    expectCallable([...fresh, ...stale]);
  });

  it("rework feedback is read first", () => {
    const next = nextActionsForState(
      state({ reworkFeedback: { body: "Tests red", rejectedAt: "2026-12-07T00:00:00Z" } })
    );
    expect(next[0].args).toEqual({ action: "get_handoff_context", taskId: "42" });
  });

  it("an exhausted budget means stop and release, never heartbeat", () => {
    const next = nextActionsForState(
      state({
        agent: { ...state().agent, status: "budget_exhausted" },
      })
    );
    expect(next.map((n) => n.args.action)).toEqual(["release_task"]);
  });

  it("an agent awaiting review is pointed at the verdict", () => {
    const next = nextActionsForState(
      state({ agent: { ...state().agent, status: "needs_review" } })
    );
    expect(next.map((n) => n.args)).toEqual([{ action: "check_work_status", taskId: "42" }]);
  });
});

/** The published output contract of an action. */
function outputOf(action: string) {
  const output = agentWorkTool.specs.find((s) => s.name === action)?.output;
  if (!output) throw new Error(`${action} declares no output schema`);
  return output;
}

/** Every recommended call must be accepted by the tool it names. */
function expectSendable(actions: NextAction[]) {
  const schemas: Record<string, { safeParse(v: unknown): { success: boolean } }> = {
    agent_work: agentWorkTool.schema,
    discover_tools: discoverToolsSchema,
    insights: insightsTool.schema,
  };
  for (const next of actions) {
    const schema = schemas[next.tool];
    expect(schema, `unexpected tool ${next.tool}`).toBeDefined();
    expect(schema?.safeParse(next.args).success, JSON.stringify(next)).toBe(true);
  }
}

describe("agent_work refusals always leave a next step", () => {
  let checkout: Checkout;

  beforeEach(() => {
    checkout = {
      checkoutTask: vi.fn(),
      releaseTask: vi.fn(),
      completeTask: vi.fn(),
      processHeartbeat: vi.fn(),
      submitForReview: vi.fn(),
      approveTask: vi.fn(),
      rejectTask: vi.fn(),
    };
    holder.checkout = checkout;
    holder.store = new InMemoryAgentStore();
    holder.defaultProject = "P1";
  });

  const lifecycleCalls: Array<[keyof Checkout, Parameters<typeof executeAgentWork>[0]]> = [
    ["checkoutTask", { action: "checkout_task", agentId: "w1", projectId: "P1" } as never],
    ["releaseTask", { action: "release_task", agentId: "w1", taskId: "42" } as never],
    [
      "completeTask",
      { action: "complete_task", agentId: "w1", taskId: "42", summary: "done" } as never,
    ],
    ["processHeartbeat", { action: "heartbeat", agentId: "w1", status: "working" } as never],
    ["submitForReview", { action: "submit_for_review", agentId: "w1", taskId: "42" } as never],
    ["approveTask", { action: "approve_task", reviewerId: "r1", taskId: "42" } as never],
    [
      "rejectTask",
      { action: "reject_task", reviewerId: "r1", taskId: "42", feedback: "fix it" } as never,
    ],
  ];

  it.each(AGENT_WORK_REFUSAL_CODES)(
    "%s carries a sendable recovery on every lifecycle call",
    async (code) => {
      for (const [method, args] of lifecycleCalls) {
        checkout[method]?.mockResolvedValue({ success: false, code, message: "refused" });
        const outcome = await outcomeOf(args);
        expect(outcome.ok, `${args.action} ${code}`).toBe(false);
        expect(outcome.nextActions.length, `${args.action} ${code}`).toBeGreaterThan(0);
        expectSendable(outcome.nextActions);
      }
    }
  );

  it.each(AGENT_WORK_REFUSAL_CODES)("%s has a recovery even without a task or project", (code) => {
    holder.defaultProject = undefined;
    const actions = recoveryActions(code, "w1");
    expect(actions.length).toBeGreaterThan(0);
    expectSendable(actions);
  });

  it("an unknown agent is told to register, from get_my_state and from register refusals alike", async () => {
    holder.store = new InMemoryAgentStore();
    const lost = await outcomeOf({
      action: "get_my_state",
      agentId: "ghost",
      staleAfterMinutes: 30,
    });
    expect(lost.nextActions[0]).toMatchObject({ tool: "agent_work", args: { action: "register" } });

    const orphan = await outcomeOf({
      action: "register",
      name: "child",
      role: "engineer",
      runtime: "claude-code",
      capabilities: [],
      parentAgentId: "ghost",
    });
    expect(orphan.code).toBe("PARENT_NOT_FOUND");
    expect(orphan.nextActions[0]).toMatchObject({
      tool: "agent_work",
      args: { action: "register" },
    });
  });

  it("an invalid task id explains the format and points at the agent's state", () => {
    const actions = recoveryActions("INVALID_TASK_ID", "w1");
    expect(actions.map((a) => a.args)).toEqual([{ action: "get_my_state", agentId: "w1" }]);
    expect(actions[0]?.reason).toMatch(/digit string/);
  });

  it("NOT_IN_REVIEW after a pinned review checkout offers the review queue", () => {
    const actions = recoveryActions("NOT_IN_REVIEW", "r1", "P1", undefined, true).map(
      (a) => a.args
    );
    expect(actions[0]).toMatchObject({
      action: "checkout_task",
      agentId: "r1",
      reviewQueue: true,
    });
  });

  it("NOT_IN_REVIEW points at the task's status and the agent's state", () => {
    expect(recoveryActions("NOT_IN_REVIEW", "r1", undefined, "42").map((a) => a.args)).toEqual([
      { action: "check_work_status", taskId: "42" },
      { action: "get_my_state", agentId: "r1" },
    ]);
  });
});

describe("agent_work heartbeat guidance follows the reported status", () => {
  beforeEach(() => {
    holder.checkout = {
      processHeartbeat: vi.fn().mockResolvedValue({ success: true, message: "ok" }),
    };
    holder.store = new InMemoryAgentStore();
  });

  it("a blocked beat never suggests submitting: it offers context, release and the unblock beat", async () => {
    const outcome = await outcomeOf({
      action: "heartbeat",
      agentId: "w1",
      status: "blocked",
      taskId: "7",
      blockerDescription: "waiting on API key",
    });

    const actions = outcome.nextActions.map((n) => n.args.action);
    expect(actions).not.toContain("submit_for_review");
    expect(actions).toEqual(["get_handoff_context", "release_task", "heartbeat"]);
    expect(outcome.nextActions[1]?.args).toMatchObject({ reason: "waiting on API key" });
    expectCallable(outcome.nextActions);
  });

  it("a working beat still offers submit_for_review", async () => {
    const outcome = await outcomeOf({
      action: "heartbeat",
      agentId: "w1",
      status: "working",
      taskId: "7",
    });
    expect(outcome.nextActions.map((n) => n.args.action)).toEqual([
      "submit_for_review",
      "release_task",
    ]);
  });
});

describe("agent_work check_work_status once a PR exists", () => {
  beforeEach(() => {
    holder.store = new InMemoryAgentStore([
      agent("w1", { currentTaskId: "42", status: "working" }),
    ]);
  });

  const withPr = (over: Record<string, unknown>) => {
    holder.workStatus = {
      taskId: "42",
      prNumber: 9,
      prState: "open",
      reviewStatus: "pending",
      ...over,
    };
    return outcomeOf({ action: "check_work_status", taskId: "42" });
  };

  it("a pending review is polled again with the same PR", async () => {
    const outcome = await withPr({});
    expect(outcome.nextActions).toHaveLength(1);
    expect(outcome.nextActions[0]?.args).toEqual({
      action: "check_work_status",
      taskId: "42",
      prNumber: 9,
    });
  });

  it("a draft PR is polled until it is ready", async () => {
    const outcome = await withPr({ prState: "draft" });
    expect(outcome.nextActions[0]?.args).toMatchObject({ action: "check_work_status" });
    expect(outcome.nextActions[0]?.reason).toMatch(/draft/);
  });

  it("requested changes send the author to the feedback, then back to polling", async () => {
    const outcome = await withPr({ reviewStatus: "changes_requested" });
    expect(outcome.nextActions.map((n) => n.args.action)).toEqual([
      "get_handoff_context",
      "check_work_status",
    ]);
  });

  it.each([
    ["merged", { prState: "merged" }],
    ["approved", { reviewStatus: "approved" }],
  ])("a %s PR sends its holder to complete the task", async (_name, over) => {
    const outcome = await withPr(over);
    expect(outcome.nextActions[0]).toMatchObject({
      tool: "agent_work",
      args: { action: "complete_task", agentId: "w1", taskId: "42", prNumber: 9 },
    });
    expectCallable(outcome.nextActions);
  });

  it("a closed PR sends the holder to record a new work product", async () => {
    const outcome = await withPr({ prState: "closed" });
    expect(outcome.nextActions[0]).toMatchObject({
      tool: "agent_work",
      args: { action: "submit_work_product", agentId: "w1", taskId: "42" },
    });
  });

  it("with no holder a merged PR still yields a next call", async () => {
    holder.store = new InMemoryAgentStore([agent("w1")]);
    const outcome = await withPr({ prState: "merged" });
    expect(outcome.nextActions.length).toBeGreaterThan(0);
  });
});

describe("agent_work submit_work_product", () => {
  it("is refused NOT_TASK_OWNER for an agent that does not hold the task", async () => {
    holder.store = new InMemoryAgentStore([
      agent("idler"),
      agent("w1", { status: "working", currentTaskId: "42" }),
    ]);

    const outcome = await outcomeOf({
      action: "submit_work_product",
      agentId: "idler",
      taskId: "42",
      summary: "I did it",
      commitShas: [],
      filesChanged: [],
    });

    expect(outcome).toMatchObject({ ok: false, code: "NOT_TASK_OWNER" });
    expect(outcome.nextActions.length).toBeGreaterThan(0);
  });
});

describe("agent_work withdraw_submission", () => {
  let checkout: Checkout;

  beforeEach(() => {
    checkout = { withdrawSubmission: vi.fn() };
    holder.checkout = checkout;
    holder.store = new InMemoryAgentStore();
    holder.defaultProject = "P1";
  });

  it("returns the task to its holder with the working calls and drops the stale insights snapshot", async () => {
    checkout.withdrawSubmission.mockResolvedValue({ success: true, message: "withdrawn" });

    const outcome = await outcomeOf({ action: "withdraw_submission", taskId: "42", agentId: "w1" });

    expect(checkout.withdrawSubmission).toHaveBeenCalledWith("42", "w1");
    expect(outcome.ok).toBe(true);
    expect(outcome.nextActions.map((n) => n.args.action)).toEqual([
      "get_handoff_context",
      "heartbeat",
    ]);
    expect(holder.invalidations).toHaveLength(1);
  });

  it.each([
    "NOT_TASK_OWNER",
    "NOT_IN_REVIEW",
    "CLAIM_HELD",
    "ISSUE_NOT_IN_PROJECT",
    "PROJECT_FIELDS_MISSING",
    "AGENT_NOT_FOUND",
  ])("%s is a typed refusal with a sendable next call", async (code) => {
    checkout.withdrawSubmission.mockResolvedValue({ success: false, code, message: "no" });

    const outcome = await outcomeOf({ action: "withdraw_submission", taskId: "42", agentId: "w1" });

    expect(outcome).toMatchObject({ ok: false, code });
    expect(outcome.nextActions.length).toBeGreaterThan(0);
    expectSendable(outcome.nextActions);
  });

  it("an ended submission points the agent at a new claim, not back at the dead task", async () => {
    checkout.withdrawSubmission.mockResolvedValue({
      success: true,
      message: "ended",
      warnings: ["Nothing was restored on the board"],
    });

    const outcome = await outcomeOf({ action: "withdraw_submission", taskId: "42", agentId: "w1" });

    expect(outcome.nextActions.map((n) => n.args.action)).toEqual(["checkout_task"]);
  });
});

describe("agent_work get_my_state by name", () => {
  beforeEach(() => {
    holder.checkout = {};
    holder.store = new InMemoryAgentStore([agent("worker-a", { name: "Worker A" })]);
  });

  it("finds an agent by its registered name when the id was lost", async () => {
    const outcome = await outcomeOf({
      action: "get_my_state",
      name: "worker-a",
      staleAfterMinutes: 30,
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.data).toMatchObject({ agent: { id: "worker-a" } });
  });

  it("is refused AGENT_NOT_FOUND for an unknown name", async () => {
    const outcome = await outcomeOf({
      action: "get_my_state",
      name: "ghost",
      staleAfterMinutes: 30,
    });
    expect(outcome).toMatchObject({ ok: false, code: "AGENT_NOT_FOUND" });
  });

  it.each([
    ["neither", {}],
    ["both", { agentId: "worker-a", name: "worker-a" }],
  ])("is refused AGENT_REF_INVALID with %s of agentId and name", async (_label, ref) => {
    const outcome = await outcomeOf({
      action: "get_my_state",
      staleAfterMinutes: 30,
      ...ref,
    } as never);
    expect(outcome).toMatchObject({ ok: false, code: "AGENT_REF_INVALID" });
    expect(outcome.nextActions[0]).toMatchObject({ tool: "agent_work" });
  });

  it("AGENT_KEY_IN_USE recovery reads the state by name", () => {
    const [next] = recoveryActions("AGENT_KEY_IN_USE", "worker-a");
    expect(next.args).toEqual({ action: "get_my_state", name: "worker-a" });
    expect(agentWorkTool.schema.safeParse(next.args).success).toBe(true);
  });
});

describe("agent_work register of an existing identity", () => {
  it("resumes the record and points at its state instead of a fresh checkout", async () => {
    holder.checkout = {};
    holder.store = new InMemoryAgentStore();
    const input = {
      action: "register",
      name: "resumer",
      role: "engineer",
      runtime: "claude-code",
      capabilities: [] as string[],
    } as const;
    const first = await outcomeOf(input);
    const again = await outcomeOf(input);

    expect(again.ok).toBe(true);
    expect((again.data as { id: string }).id).toBe((first.data as { id: string }).id);
    expect(again.state).toMatchObject({ resumed: true });
    expect(again.nextActions.map((n) => n.args.action)).toEqual(["get_my_state"]);
    expect((holder.store as InMemoryAgentStore).agents.size).toBe(1);
  });
});

describe("agent_work needs_review recommendations", () => {
  const waiting = (overSla: boolean): AgentState => ({
    agent: {
      id: "w1",
      name: "w1",
      role: "engineer",
      runtime: "claude-code",
      status: "needs_review",
      capabilities: [],
    },
    task: { taskId: "42", issueNumber: 42, title: "Add login", url: "https://x/42" },
    budget: null,
    heartbeat: { staleAfterMinutes: 30, isStale: false, ageMinutes: 2 },
    review: { submittedAt: "2026-12-07T00:00:00Z", waitingMinutes: 500, slaMinutes: 240, overSla },
    caveats: [],
  });

  it("within the SLA only waits", () => {
    expect(nextActionsForState(waiting(false)).map((n) => n.args.action)).toEqual([
      "check_work_status",
    ]);
  });

  it("past the SLA also offers to withdraw the submission", () => {
    const next = nextActionsForState(waiting(true));
    expect(next.map((n) => n.args.action)).toEqual(["check_work_status", "withdraw_submission"]);
    expect(next[1].args).toEqual({ action: "withdraw_submission", agentId: "w1", taskId: "42" });
  });
});
