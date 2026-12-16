import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionOutcome } from "../../../../../../domain/contract";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeAgentManage as executeAgentManageRaw } from "../../../../../../infrastructure/tools/compound/tools/agent_manage/executor";
import { agentManageTool } from "../../../../../../infrastructure/tools/compound/tools/agent_manage/schema";
import { conforming } from "../../../../../helpers/conformingExecutor";
import { InMemoryAgentStore } from "../../../../../helpers/InMemoryAgentStore";

const executeAgentManage = conforming(agentManageTool, executeAgentManageRaw);

const holder = vi.hoisted(() => ({
  enabled: false,
  store: undefined as unknown,
  graphql: undefined as unknown,
  checkout: undefined as unknown,
}));

vi.mock("../../../../../../env", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    get COPILOT_AGENT_ENABLED() {
      return holder.enabled;
    },
  };
});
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
  createGitHubFactory: () => ({
    getConfig: () => ({ owner: "o", repo: "r" }),
    graphql: holder.graphql,
  }),
}));
vi.mock("../../../../../../infrastructure/tools/compound/shared/services", () => ({
  getPMS: () => ({}),
  getBriefService: () => ({}),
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

const run = (args: Record<string, unknown>) =>
  executeAgentManage(args as never) as Promise<ActionOutcome<Record<string, unknown>>>;

function githubWith(copilotAssignable: boolean, pr?: { state: string; isDraft: boolean }) {
  const issue = {
    id: "I_42",
    number: 42,
    title: "Fix login",
    state: "OPEN",
    assignees: { nodes: [] },
  };
  return vi.fn(async (query: string) => {
    if (query.includes("addAssigneesToAssignable")) return {};
    if (query.includes("suggestedActors")) {
      return {
        repository: {
          id: "R_1",
          issue,
          suggestedActors: {
            nodes: copilotAssignable
              ? [{ login: "copilot-swe-agent", __typename: "Bot", id: "BOT_1" }]
              : [],
          },
        },
      };
    }
    const prNode = pr && {
      number: 7,
      title: "Fix login",
      url: "https://github.com/o/r/pull/7",
      state: pr.state,
      merged: pr.state === "MERGED",
      isDraft: pr.isDraft,
      headRefName: "copilot/fix",
      author: { login: "copilot-swe-agent" },
    };
    return {
      repository: {
        issue: {
          ...issue,
          closedByPullRequestsReferences: { nodes: prNode ? [prNode] : [] },
          timelineItems: { nodes: [] },
        },
      },
    };
  });
}

beforeEach(() => {
  holder.enabled = false;
  holder.store = new InMemoryAgentStore();
  holder.graphql = githubWith(true);
  holder.checkout = {
    checkoutTask: vi.fn(async (agentId: string, options: { issueNumber: number }) => {
      await (holder.store as InMemoryAgentStore).updateAgent(agentId, (a) => ({
        ...a,
        currentTaskId: String(options.issueNumber),
        status: "working",
      }));
      return { success: true, message: "ok" };
    }),
  };
});

describe("agent_manage Copilot actions", () => {
  it("refuse with COPILOT_DISABLED while COPILOT_AGENT_ENABLED is off", async () => {
    const delegate = await run({ action: "delegate_to_copilot", taskId: "42", projectId: "P1" });
    const status = await run({ action: "copilot_status", taskId: "42" });

    for (const outcome of [delegate, status]) {
      expect(outcome).toMatchObject({ ok: false, code: "COPILOT_DISABLED" });
    }
    expect(holder.graphql).not.toHaveBeenCalled();
    expect((holder.store as InMemoryAgentStore).agents.size).toBe(0);
  });

  it("report COPILOT_UNAVAILABLE as a refusal, not a crash, on a plan without the coding agent", async () => {
    holder.enabled = true;
    holder.graphql = githubWith(false);

    const outcome = await run({ action: "delegate_to_copilot", taskId: "42", projectId: "P1" });

    expect(outcome).toMatchObject({ ok: false, code: "COPILOT_UNAVAILABLE" });
    expect((holder.store as InMemoryAgentStore).agents.size).toBe(0);
  });

  it("delegate claims for copilot-42 and points the caller at copilot_status", async () => {
    holder.enabled = true;

    const outcome = await run({ action: "delegate_to_copilot", taskId: "42", projectId: "P1" });

    expect(outcome.ok).toBe(true);
    expect(outcome.data).toMatchObject({ assigned: true, agentId: "copilot-42" });
    expect(outcome.nextActions).toEqual([
      expect.objectContaining({
        tool: "agent_manage",
        args: { action: "copilot_status", taskId: "42" },
        effect: "read",
      }),
    ]);
  });

  it("copilot_status of a merged PR advertises the sync as a write next action", async () => {
    holder.enabled = true;
    await run({ action: "delegate_to_copilot", taskId: "42", projectId: "P1" });
    holder.graphql = githubWith(true, { state: "MERGED", isDraft: false });

    const outcome = await run({ action: "copilot_status", taskId: "42" });

    expect(outcome.data).toMatchObject({ phase: "merged", pendingTransition: "complete" });
    expect(outcome.nextActions).toEqual([
      expect.objectContaining({
        args: { action: "delegate_to_copilot", taskId: "42" },
        effect: "write",
      }),
    ]);
  });

  it("copilot_status is declared read and delegate_to_copilot write, so MCP_READ_ONLY blocks only the latter", () => {
    const effects = Object.fromEntries(agentManageTool.specs.map((s) => [s.name, s.effect]));
    expect(effects.copilot_status).toBe("read");
    expect(effects.delegate_to_copilot).toBe("write");
  });

  it("rejects a non-canonical task id and an issueNumber parameter", () => {
    expect(
      explainInvalidCall(agentManageTool, { action: "delegate_to_copilot", taskId: "issue-42" })
    ).toMatch(/digit string/);
    expect(
      explainInvalidCall(agentManageTool, { action: "copilot_status", issueNumber: 42 })
    ).toMatch(/Unknown parameter 'issueNumber'/);
  });
});
