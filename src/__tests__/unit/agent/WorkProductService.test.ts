import { beforeEach, describe, expect, it, type Mock, type Mocked, vi } from "vitest";
import type { Agent, WorkProduct } from "../../../domain/agent-orchestration-types";
import { defaultOpsPolicyDocument, type WorkLoopPolicy } from "../../../domain/policy";
import type { AgentStore } from "../../../infrastructure/agent/AgentStore";
import type { WorkProductStore } from "../../../infrastructure/agent/WorkProductStore";
import type { GitHubRepositoryFactory } from "../../../infrastructure/github/GitHubRepositoryFactory";
import { WorkProductService } from "../../../services/agent/WorkProductService";
import { InMemoryAgentStore } from "../../helpers/InMemoryAgentStore";
import { asFactory } from "../../helpers/mockTypes";

vi.mock("../../../infrastructure/github/GitHubRepositoryFactory", () => {
  const mockFactory = vi.fn().mockImplementation(function () {
    return {
      createIssueRepository: vi.fn(),
      createMilestoneRepository: vi.fn(),
      createProjectRepository: vi.fn(),
      createSprintRepository: vi.fn(),
      createProjectWorkflowRepository: vi.fn(),
      createSubIssueRepository: vi.fn(),
      createStatusUpdateRepository: vi.fn(),
    };
  });
  return { GitHubRepositoryFactory: mockFactory };
});

const LIST_FIELDS_RESPONSE = {
  node: {
    fields: {
      nodes: [
        { id: "f-branch", name: "agent_work_branch", dataType: "TEXT" },
        { id: "f-pr", name: "agent_pr_number", dataType: "NUMBER" },
        {
          id: "f-status",
          name: "agent_status",
          dataType: "SINGLE_SELECT",
          options: [{ id: "opt-review", name: "review" }],
        },
      ],
    },
  },
};

function makeProduct(overrides: Partial<WorkProduct> = {}): WorkProduct {
  return {
    id: "wp-1",
    agentId: "agent-1",
    taskId: "42",
    branch: "feat/login",
    prNumber: 99,
    commitShas: ["abc123"],
    filesChanged: ["src/login.ts"],
    summary: "Added login form",
    submittedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function makeAgent(id: string, over: Partial<Agent> = {}): Agent {
  return {
    id,
    name: id,
    role: "engineer",
    runtime: "claude-code",
    capabilities: [],
    status: "working",
    registeredAt: "2026-01-01T00:00:00Z",
    ...over,
  };
}

describe("WorkProductService", () => {
  let service: WorkProductService;
  let agents: InMemoryAgentStore;
  let workLoop: WorkLoopPolicy;
  /** The pull request the fake GitHub returns for `pullRequest(number:)`; null = no such PR. */
  let pullRequest: { body: string; linked: number[]; state?: string } | null;
  let mockFactory: Mocked<GitHubRepositoryFactory>;
  let mockStore: {
    submit: Mock<() => Promise<void>>;
    listForIssue: Mock<() => Promise<WorkProduct[]>>;
  };
  let itemFieldValues: Array<{ field: { name: string }; text: string }>;
  let graphqlMock: Mock<(query: string, vars: Record<string, unknown>) => Promise<unknown>>;
  let octokit: {
    rest: { issues: { listForRepo: Mock<() => Promise<{ data: unknown[] }>> } };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    itemFieldValues = [];
    // Gates off here: these tests cover storage; the "work-loop policy" group covers the gates.
    workLoop = { requireReview: false, requireLinkedPr: false, reviewerRoleRequired: false };
    pullRequest = { body: "", linked: [] };
    agents = new InMemoryAgentStore([
      makeAgent("agent-1", { currentTaskId: "42" }),
      makeAgent("idler"),
    ]);

    octokit = {
      rest: {
        issues: {
          listForRepo: vi.fn(async () => ({
            data: [{ number: 42, pull_request: undefined }],
          })),
        },
      },
    };

    graphqlMock = vi.fn(async (query: string, vars: Record<string, unknown>) => {
      if (query.includes("pullRequest(number")) {
        return {
          repository: {
            pullRequest: pullRequest
              ? {
                  number: vars.number,
                  url: `https://github.com/o/r/pull/${vars.number}`,
                  state: pullRequest.state ?? "OPEN",
                  body: pullRequest.body,
                  closingIssuesReferences: {
                    nodes: pullRequest.linked.map((number) => ({ number })),
                  },
                }
              : null,
          },
        };
      }
      if (vars.projectId) return LIST_FIELDS_RESPONSE;
      if (vars.number != null) {
        return {
          repository: {
            issue: {
              projectItems: {
                nodes: [
                  {
                    id: "item-42",
                    project: { id: "project-1" },
                    fieldValues: { nodes: itemFieldValues },
                  },
                ],
              },
            },
          },
        };
      }
      return { repository: { issue: null } };
    });

    mockFactory = {
      getConfig: vi.fn(() => ({ owner: "o", repo: "r" })),
      getOctokit: vi.fn(() => octokit),
      graphql: graphqlMock,
    } as unknown as Mocked<GitHubRepositoryFactory>;

    mockStore = {
      submit: vi.fn(async () => {}),
      listForIssue: vi.fn(async () => []),
    };

    service = new WorkProductService(
      asFactory(mockFactory),
      mockStore as unknown as WorkProductStore,
      agents as unknown as AgentStore,
      { get: async () => ({ ...defaultOpsPolicyDocument(new Date()), workLoop }) }
    );
  });

  it("persists the work product and updates project fields", async () => {
    await service.submitWorkProduct(makeProduct());

    expect(mockStore.submit).toHaveBeenCalledWith(
      42,
      expect.objectContaining({ agentId: "agent-1" })
    );
    // Branch and PR number land on the board; the status is not touched: submit_for_review moves it.
    const writes = graphqlMock.mock.calls
      .filter(([q]) => String(q).includes("updateProjectV2ItemFieldValue"))
      .flatMap(([, vars]) =>
        Object.entries(vars as Record<string, string>)
          .filter(([key]) => /^f\d+$/.test(key))
          .map(([, fieldId]) => fieldId)
      );
    expect(writes.sort()).toEqual(["f-branch", "f-pr"]);
  });

  it("reports a board field that could not be written instead of hiding it", async () => {
    graphqlMock.mockImplementation(async (query: string, vars: Record<string, unknown>) => {
      if (query.includes("updateProjectV2ItemFieldValue")) throw new Error("FORBIDDEN");
      if (vars.projectId) return LIST_FIELDS_RESPONSE;
      return {
        repository: {
          issue: {
            projectItems: {
              nodes: [{ id: "item-42", project: { id: "project-1" }, fieldValues: { nodes: [] } }],
            },
          },
        },
      };
    });

    const result = await service.submitWorkProduct(makeProduct());

    expect(result.success).toBe(true);
    expect(result).toMatchObject({ warnings: [expect.stringContaining("FORBIDDEN")] });
    expect(mockStore.submit).toHaveBeenCalledOnce();
  });

  it("stamps the claim time from the claimed item so cycle time is claim to submission", async () => {
    itemFieldValues = [{ field: { name: "agent_claimed_at" }, text: "2025-12-31T22:00:00.000Z" }];

    await service.submitWorkProduct(makeProduct());

    expect(mockStore.submit).toHaveBeenCalledWith(
      42,
      expect.objectContaining({ claimedAt: "2025-12-31T22:00:00.000Z" })
    );
  });

  it("submits without a claim time when the item records none", async () => {
    await service.submitWorkProduct(makeProduct());

    const submitted = mockStore.submit.mock.calls[0] as unknown as [number, WorkProduct];
    expect(submitted[1].claimedAt).toBeUndefined();
  });

  it("lists work products for an issue", async () => {
    mockStore.listForIssue.mockResolvedValue([makeProduct()]);
    const products = await service.listWorkProducts(42);
    expect(products).toHaveLength(1);
    expect(mockStore.listForIssue).toHaveBeenCalledWith(42);
  });

  it("filters work products by agent when querying", async () => {
    mockStore.listForIssue.mockResolvedValue([
      makeProduct({ agentId: "agent-1" }),
      makeProduct({ id: "wp-2", agentId: "agent-2" }),
    ]);

    const products = await service.getWorkProductsByAgent("agent-1");

    expect(products).toHaveLength(1);
    expect(products[0].agentId).toBe("agent-1");
  });
  describe("work-loop policy", () => {
    beforeEach(() => {
      workLoop = { requireReview: true, requireLinkedPr: true, reviewerRoleRequired: false };
    });

    it("refuses an agent that does not hold the task and stores nothing", async () => {
      const result = await service.submitWorkProduct(makeProduct({ agentId: "idler" }));

      expect(result).toMatchObject({ success: false, code: "NOT_TASK_OWNER" });
      expect(mockStore.submit).not.toHaveBeenCalled();
    });

    it("refuses an agent that holds a different task", async () => {
      agents.agents.set("agent-1", makeAgent("agent-1", { currentTaskId: "7" }));

      const result = await service.submitWorkProduct(makeProduct());

      expect(result).toMatchObject({ success: false, code: "NOT_TASK_OWNER" });
      expect(mockStore.submit).not.toHaveBeenCalled();
    });

    it("lets a subagent submit for the task its parent holds", async () => {
      agents.agents.set("sub", makeAgent("sub", { parentAgentId: "agent-1" }));
      pullRequest = { body: "Closes #42", linked: [] };

      const result = await service.submitWorkProduct(makeProduct({ agentId: "sub" }));

      expect(result.success).toBe(true);
    });

    it("refuses a non-canonical task id", async () => {
      const result = await service.submitWorkProduct(makeProduct({ taskId: "issue-42" }));

      expect(result).toMatchObject({ success: false, code: "INVALID_TASK_ID" });
    });

    it("requires a PR, and a stated reason does not replace it while the policy requires one", async () => {
      const result = await service.submitWorkProduct(
        makeProduct({ prNumber: undefined, noPrReason: "docs only" })
      );

      expect(result).toMatchObject({ success: false, code: "PR_REQUIRED" });
      expect(mockStore.submit).not.toHaveBeenCalled();
    });

    it("refuses a PR that does not exist", async () => {
      pullRequest = null;

      const result = await service.submitWorkProduct(makeProduct({ prNumber: 99 }));

      expect(result).toMatchObject({ success: false, code: "PR_NOT_FOUND" });
      expect(mockStore.submit).not.toHaveBeenCalled();
    });

    it("refuses a PR that does not reference the issue", async () => {
      pullRequest = { body: "Closes #41. Mentions #42 only in passing.", linked: [41] };

      const result = await service.submitWorkProduct(makeProduct({ prNumber: 99 }));

      expect(result).toMatchObject({ success: false, code: "PR_NOT_LINKED" });
      expect(result).toMatchObject({ message: expect.stringContaining("Closes #42") });
      expect(mockStore.submit).not.toHaveBeenCalled();
    });

    it("a PR closed without merging is refused PR_CLOSED", async () => {
      pullRequest = { body: "", linked: [42], state: "CLOSED" };

      const result = await service.submitWorkProduct(makeProduct({ prNumber: 99 }));

      expect(result).toMatchObject({ success: false, code: "PR_CLOSED" });
      expect(mockStore.submit).not.toHaveBeenCalled();
    });

    it("accepts a PR GitHub reports as closing the issue and records its url", async () => {
      pullRequest = { body: "", linked: [42] };

      const result = await service.submitWorkProduct(makeProduct({ prNumber: 99 }));

      expect(result).toMatchObject({
        success: true,
        product: { prUrl: "https://github.com/o/r/pull/99" },
      });
      expect(mockStore.submit).toHaveBeenCalledOnce();
    });

    it("accepts a closing keyword in the PR description, but not a number that only starts with the issue's", async () => {
      pullRequest = { body: "Fixes #420", linked: [] };
      expect(await service.submitWorkProduct(makeProduct({ prNumber: 99 }))).toMatchObject({
        success: false,
        code: "PR_NOT_LINKED",
      });

      pullRequest = { body: "This resolves #42.", linked: [] };
      expect(await service.submitWorkProduct(makeProduct({ prNumber: 99 }))).toMatchObject({
        success: true,
      });
    });

    it("accepts a product without a PR, with its reason, once the policy turns the PR requirement off", async () => {
      workLoop = { requireReview: true, requireLinkedPr: false, reviewerRoleRequired: false };

      const result = await service.submitWorkProduct(
        makeProduct({ prNumber: undefined, noPrReason: "docs only, pushed to main" })
      );

      expect(result).toMatchObject({
        success: true,
        product: { noPrReason: "docs only, pushed to main" },
      });
      expect(graphqlMock.mock.calls.some(([q]) => String(q).includes("pullRequest(number"))).toBe(
        false
      );
    });
  });
});
