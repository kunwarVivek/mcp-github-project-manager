import { beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubApiError, ResourceNotFoundError } from "../../../../domain/errors";
import { MCPErrorCode } from "../../../../domain/mcp-types";
import { ResourceType } from "../../../../domain/resource-types";
import { GitHubErrorHandler } from "../../../../infrastructure/github/GitHubErrorHandler";
import { IdempotencyConflictError } from "../../../../infrastructure/idempotency";
import type { ILogger } from "../../../../infrastructure/logger/index";
import { ToolDispatcher } from "../../../../infrastructure/mcp/ToolDispatcher";
import { createMutationAuditLog } from "../../../../infrastructure/observability/MutationAuditLog";
import { specToolDefinition } from "../../../../infrastructure/tools/compound/shared/spec";
import { executeManageIssues } from "../../../../infrastructure/tools/compound/tools/manage_issues/executor";
import { manageIssuesTool } from "../../../../infrastructure/tools/compound/tools/manage_issues/schema";
import { executeManageLabels } from "../../../../infrastructure/tools/compound/tools/manage_labels/executor";
import { manageLabelsTool } from "../../../../infrastructure/tools/compound/tools/manage_labels/schema";
import { executeManagePrs } from "../../../../infrastructure/tools/compound/tools/manage_prs/executor";
import { managePrsTool } from "../../../../infrastructure/tools/compound/tools/manage_prs/schema";
import { executeManageSprints } from "../../../../infrastructure/tools/compound/tools/manage_sprints/executor";
import { manageSprintsTool } from "../../../../infrastructure/tools/compound/tools/manage_sprints/schema";
import { executeManageStatusUpdates } from "../../../../infrastructure/tools/compound/tools/manage_status_updates/executor";
import { manageStatusUpdatesTool } from "../../../../infrastructure/tools/compound/tools/manage_status_updates/schema";
import { executeSystem } from "../../../../infrastructure/tools/compound/tools/system/executor";
import { systemTool } from "../../../../infrastructure/tools/compound/tools/system/schema";
import { mapErrorToMCPError } from "../../../../services/utils/ErrorMapper";
import { partialFake } from "../../../helpers/aiFakes";

const pms = vi.hoisted(() => ({
  labels: { createLabel: vi.fn(), listLabelsPage: vi.fn() },
  sprints: { deleteSprint: vi.fn() },
  iterations: { assignItemsToIteration: vi.fn() },
  issues: { deleteDraftIssue: vi.fn(), removeIssueBlocker: vi.fn() },
  subIssues: { removeSubIssue: vi.fn() },
  pullRequests: { getPullRequest: vi.fn() },
  projects: { getStatusUpdate: vi.fn() },
}));
vi.mock("../../../../infrastructure/tools/compound/shared/services", () => ({
  getPMS: () => pms,
}));
vi.mock("../../../../infrastructure/tools/compound/shared/runtime", () => ({
  getAuditLog: () => undefined,
  getDoctorService: () => undefined,
  getOpsPolicyProvider: () => ({ get: vi.fn(), update: vi.fn() }),
}));

const meta = { title: "t", description: "d", group: "core" } as const;
const executors: Record<string, (args: never) => Promise<unknown>> = {
  manage_labels: executeManageLabels,
  manage_prs: executeManagePrs,
  manage_sprints: executeManageSprints,
  manage_issues: executeManageIssues,
  manage_status_updates: executeManageStatusUpdates,
  system: executeSystem,
};
const tools = Object.fromEntries(
  [
    manageLabelsTool,
    managePrsTool,
    manageSprintsTool,
    manageIssuesTool,
    manageStatusUpdatesTool,
    systemTool,
  ].map((t) => [t.name, specToolDefinition(t, meta)])
);

const dispatcher = new ToolDispatcher({
  registry: {
    getTool: ((name: string) => tools[name]) as never,
    execute: (name, args) => executors[name]?.(args as never) as Promise<unknown>,
  },
  budget: () => partialFake({}),
  audit: createMutationAuditLog({ enabled: false, path: "unused" }),
  logger: partialFake<ILogger>({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  policy: () => ({ readOnly: false, deny: [] }),
  rateLimit: () => undefined,
});

/** What GitHubErrorHandler + safeCall make of a raw failure, as the services surface it. */
const handler = new GitHubErrorHandler();
const surfaced = (raw: unknown, context = "testing") =>
  mapErrorToMCPError(handler.handleError(raw, context));

const graphqlNotFound = () =>
  Object.assign(new Error("Could not resolve to a node"), {
    errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node with the global id 'x'" }],
  });

function errorOf(result: { _meta?: Record<string, unknown> }) {
  return result._meta?.error as { code: unknown; data?: { hint?: string }; hint?: string };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("refusals reach the client with a stable code and a hint, never -32000", () => {
  it("manage_status_updates get on an unknown id is STATUS_UPDATE_NOT_FOUND", async () => {
    pms.projects.getStatusUpdate.mockRejectedValue(surfaced(graphqlNotFound()));

    const result = await dispatcher.dispatch("manage_status_updates", {
      action: "get",
      statusUpdateId: "PVTSU_missing",
    });

    expect(result.isError).toBe(true);
    expect(errorOf(result).code).toBe("STATUS_UPDATE_NOT_FOUND");
    expect(JSON.stringify(result.content)).toContain("manage_status_updates list");
  });

  it("manage_prs get on an unknown pull request is a typed NOT_FOUND naming the id", async () => {
    pms.pullRequests.getPullRequest.mockRejectedValue(
      surfaced(new GitHubApiError("Not Found", 404, "API_ERROR"))
    );

    const result = await dispatcher.dispatch("manage_prs", { action: "get", pullNumber: 999999 });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: false, code: "NOT_FOUND" });
    const outcome = result.structuredContent as { state: { hint: string }; nextActions: unknown[] };
    expect(outcome.state.hint).toContain("999999");
    expect(outcome.nextActions.length).toBeGreaterThan(0);
  });

  it("an idempotencyKey reused with different arguments is IDEMPOTENCY_CONFLICT with the key", async () => {
    pms.labels.createLabel.mockRejectedValue(new IdempotencyConflictError("key-1"));

    const result = await dispatcher.dispatch("manage_labels", { action: "create", name: "bug" });

    expect(result.isError).toBe(true);
    expect(result._meta?.error).toMatchObject({ code: "IDEMPOTENCY_CONFLICT", key: "key-1" });
    expect(JSON.stringify(result.content)).toContain("already used with different arguments");
  });

  it("manage_labels create for an existing label is LABEL_EXISTS", async () => {
    pms.labels.createLabel.mockRejectedValue(
      surfaced(
        Object.assign(new Error("Validation Failed"), {
          status: 422,
          response: {
            data: {
              message: "Validation Failed",
              errors: [{ resource: "Label", code: "already_exists", field: "name" }],
            },
          },
        })
      )
    );

    const result = await dispatcher.dispatch("manage_labels", { action: "create", name: "bug" });

    expect(result.isError).toBe(true);
    expect(errorOf(result).code).toBe("LABEL_EXISTS");
    expect(JSON.stringify(result.content)).toContain("already exists");
  });

  it("system update_policy with an invalid patch is POLICY_INVALID", async () => {
    const result = await dispatcher.dispatch("system", { action: "update_policy" });

    expect(result.isError).toBe(true);
    expect(errorOf(result).code).toBe("POLICY_INVALID");
    expect(JSON.stringify(result.content)).toContain("nothing was changed");
  });

  it("manage_sprints delete of a missing sprint is SPRINT_NOT_FOUND", async () => {
    pms.sprints.deleteSprint.mockRejectedValue(
      mapErrorToMCPError(new ResourceNotFoundError(ResourceType.SPRINT, "PVTI_gone"))
    );

    const result = await dispatcher.dispatch("manage_sprints", {
      action: "delete",
      projectId: "PVT_1",
      sprintId: "PVTI_gone",
      confirm: true,
    });

    expect(result.isError).toBe(true);
    expect(errorOf(result).code).toBe("SPRINT_NOT_FOUND");
  });

  it("manage_sprints assign_items to an unknown sprint is a NOT_FOUND refusal, not PARTIAL_FAILURE", async () => {
    pms.iterations.assignItemsToIteration.mockRejectedValue(
      new ResourceNotFoundError(ResourceType.SPRINT, "0a1b2c3d")
    );

    const result = await dispatcher.dispatch("manage_sprints", {
      action: "assign_items",
      projectId: "PVT_1",
      sprintId: "0a1b2c3d",
      itemIds: ["PVTI_1"],
    });

    expect(result.isError).toBe(true);
    expect(errorOf(result).code).toMatch(/NOT_FOUND$/);
    expect(JSON.stringify(result.content)).toContain("0a1b2c3d");
  });

  it("manage_issues delete_draft of a missing draft is DRAFT_NOT_FOUND", async () => {
    pms.issues.deleteDraftIssue.mockRejectedValue(surfaced(graphqlNotFound()));

    const result = await dispatcher.dispatch("manage_issues", {
      action: "delete_draft",
      projectId: "PVT_1",
      itemId: "PVTI_gone",
    });

    expect(result.isError).toBe(true);
    expect(errorOf(result).code).toBe("DRAFT_NOT_FOUND");
  });

  it("manage_issues remove_blocker of an edge that is not there is DEPENDENCY_NOT_FOUND", async () => {
    pms.issues.removeIssueBlocker.mockRejectedValue(
      surfaced(new ResourceNotFoundError(ResourceType.RELATIONSHIP, "I_1 blocked by I_2"))
    );

    const result = await dispatcher.dispatch("manage_issues", {
      action: "remove_blocker",
      issueId: "I_1",
      blockingIssueId: "I_2",
    });

    expect(result.isError).toBe(true);
    expect(errorOf(result).code).toBe("DEPENDENCY_NOT_FOUND");
  });

  it("manage_issues remove_sub_issue of a non-child is SUB_ISSUE_NOT_FOUND naming get_parent_issue", async () => {
    pms.subIssues.removeSubIssue.mockRejectedValue(
      surfaced(new ResourceNotFoundError(ResourceType.RELATIONSHIP, "#2 sub-issue of #1"))
    );

    const result = await dispatcher.dispatch("manage_issues", {
      action: "remove_sub_issue",
      parentIssueNumber: 1,
      subIssueNumber: 2,
    });

    expect(result.isError).toBe(true);
    expect(errorOf(result).code).toBe("SUB_ISSUE_NOT_FOUND");
    expect(JSON.stringify(result)).toContain("get_parent_issue");
  });
});

describe("unnamed failures are still typed at the dispatcher", () => {
  it("a GraphQL NOT_FOUND from an action without its own refusal is NOT_FOUND with a hint", async () => {
    pms.labels.listLabelsPage.mockRejectedValue(surfaced(graphqlNotFound()));

    const result = await dispatcher.dispatch("manage_labels", { action: "list" });

    expect(result.isError).toBe(true);
    expect(errorOf(result).code).toBe("NOT_FOUND");
    expect(errorOf(result).hint).toBeTruthy();
  });

  it("a network failure is transient GITHUB_UNREACHABLE and never claims a GitHub 500", async () => {
    const dns = Object.assign(new Error("fetch failed"), {
      status: 500,
      cause: Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), {
        cause: Object.assign(new Error("dns"), { code: "ENOTFOUND" }),
      }),
    });
    pms.labels.listLabelsPage.mockRejectedValue(surfaced(dns, "executing REST API call"));

    const result = await dispatcher.dispatch("manage_labels", { action: "list" });

    expect(errorOf(result).code).toBe(MCPErrorCode.GITHUB_UNREACHABLE);
    const text = JSON.stringify(result.content);
    expect(text).not.toMatch(/500/);
    expect(errorOf(result).data?.hint).toMatch(/retry/i);
  });
});

describe("a raw Octokit network failure that bypassed the executor", () => {
  it("is GITHUB_OUTCOME_UNKNOWN for a POST and never a GitHub server error", async () => {
    const raw = Object.assign(new Error("read ECONNRESET"), {
      status: 500,
      request: { method: "POST" },
      cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
    });
    pms.labels.listLabelsPage.mockRejectedValue(raw);

    const result = await dispatcher.dispatch("manage_labels", { action: "list" });

    expect(errorOf(result).code).toBe(MCPErrorCode.GITHUB_OUTCOME_UNKNOWN);
    expect(JSON.stringify(result.content)).not.toMatch(/server error/i);
  });
});

describe("a GitHub 422 that no executor turned into a refusal", () => {
  const failing = (error: Error) =>
    new ToolDispatcher({
      registry: {
        getTool: ((name: string) => tools[name]) as never,
        execute: async () => {
          throw error;
        },
      },
      budget: () => partialFake({}),
      audit: createMutationAuditLog({ enabled: false, path: "unused" }),
      logger: partialFake<ILogger>({
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }),
      policy: () => ({ readOnly: false, deny: [] }),
      rateLimit: () => undefined,
    });

  it("is an isError VALIDATION_FAILED refusal with GitHub's reason and a discover_tools next call", async () => {
    const error = new GitHubApiError(
      "Validation error: Only projects owned by an Organization can be marked as a template",
      422,
      "VALIDATION_FAILED",
      MCPErrorCode.VALIDATION_ERROR
    );
    const result = await failing(error).dispatch("manage_labels", { action: "list" });
    expect(result.isError).toBe(true);
    expect(result._meta?.error).toMatchObject({ code: "VALIDATION_FAILED" });
    expect(JSON.stringify(result.content)).toContain("marked as a template");
    expect(result.structuredContent).toMatchObject({
      ok: false,
      code: "VALIDATION_FAILED",
      state: { message: expect.stringContaining("Organization") },
      nextActions: [{ tool: "discover_tools", args: { tool: "manage_labels", action: "list" } }],
    });
  });

  it("leaves a 422 already-exists error to the generic path", async () => {
    const error = new GitHubApiError(
      "Already exists",
      422,
      "ALREADY_EXISTS",
      MCPErrorCode.ALREADY_EXISTS
    );
    const result = await failing(error).dispatch("manage_labels", { action: "list" });
    expect((result._meta?.error as { code?: string } | undefined)?.code).not.toBe(
      "VALIDATION_FAILED"
    );
  });
});
