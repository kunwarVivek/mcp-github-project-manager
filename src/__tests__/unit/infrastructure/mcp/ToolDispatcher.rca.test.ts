import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { MCPErrorCode } from "../../../../domain/mcp-types";
import type { ActionPolicy } from "../../../../domain/policy";
import { GitHubErrorHandler } from "../../../../infrastructure/github/GitHubErrorHandler";
import type { ILogger } from "../../../../infrastructure/logger/index";
import { runAsCaller } from "../../../../infrastructure/mcp/caller-context";
import { ToolDispatcher } from "../../../../infrastructure/mcp/ToolDispatcher";
import { traceContext } from "../../../../infrastructure/observability/CorrelationContext";
import { createMutationAuditLog } from "../../../../infrastructure/observability/MutationAuditLog";
import { specToolDefinition } from "../../../../infrastructure/tools/compound/shared/spec";
import { executeManageProject } from "../../../../infrastructure/tools/compound/tools/manage_project/executor";
import { manageProjectTool } from "../../../../infrastructure/tools/compound/tools/manage_project/schema";
import type { ToolDefinition } from "../../../../infrastructure/tools/ToolValidator";
import { parseActionPolicy } from "../../../../services/ops/action-policy";
import { mapErrorToMCPError } from "../../../../services/utils/ErrorMapper";
import { partialFake } from "../../../helpers/aiFakes";

const pms = vi.hoisted(() => ({ projects: { getProject: vi.fn() } }));
vi.mock("../../../../infrastructure/tools/compound/shared/services", () => ({
  getPMS: () => pms,
  getRepoFactory: () => undefined,
}));

const logger = partialFake<ILogger>({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});
const audit = createMutationAuditLog({ enabled: false, path: "unused" });
const meta = { title: "t", description: "d", group: "core" } as const;
const projectTool = specToolDefinition(manageProjectTool, meta);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("tokens spent by a call that throws are still debited", () => {
  const aiTool = {
    name: "ai_generate",
    description: "d",
    schema: z.object({ action: z.string(), agentId: z.string().optional() }),
  } as unknown as ToolDefinition<unknown>;

  it("debits what the AI call metered before it threw, and still releases the reservation", async () => {
    const debit = vi.fn(async () => ({ ok: true as const, status: { isWarning: false } }));
    const release = vi.fn();
    const dispatcher = new ToolDispatcher({
      registry: {
        getTool: (() => aiTool) as never,
        execute: async () => {
          const sink = traceContext.getStore()?.usage;
          if (sink) sink.tokens += 700;
          throw new Error("AI timed out");
        },
      },
      budget: () =>
        ({
          reserveSpend: vi.fn(async () => ({ release })),
          debitMeteredWithRetry: debit,
        }) as never,
      audit,
      logger,
      policy: () => ({ readOnly: false, deny: [] }),
      rateLimit: () => undefined,
    });

    const result = await dispatcher.dispatch("ai_generate", {
      action: "generate_prd",
      agentId: "agent-1",
    });

    expect(result.isError).toBe(true);
    expect(debit).toHaveBeenCalledWith("agent-1", 700);
    expect(release).toHaveBeenCalledOnce();
  });

  it("refuses an AI call from a remote principal that owns no agent", async () => {
    const execute = vi.fn(async () => ({ ok: true }));
    const dispatcher = new ToolDispatcher({
      registry: { getTool: (() => aiTool) as never, execute },
      budget: () => ({ reserveSpend: vi.fn(), debitMeteredWithRetry: vi.fn() }) as never,
      audit,
      logger,
      policy: () => ({ readOnly: false, deny: [] }),
      rateLimit: () => undefined,
      orchestratorPrincipals: () => [],
      principalAgents: async () => [],
    });

    const result = await runAsCaller("alice", () =>
      dispatcher.dispatch("ai_generate", { action: "generate_prd" })
    );

    expect(result.isError).toBe(true);
    expect(result._meta?.error).toMatchObject({
      code: "AgentIdRequired",
      nextActions: [{ tool: "agent_work", args: { action: "register" } }],
    });
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("policy answers before argument validation", () => {
  const dispatcherWith = (policy: ActionPolicy) =>
    new ToolDispatcher({
      registry: {
        getTool: ((name: string) => (name === "manage_project" ? projectTool : undefined)) as never,
        execute: vi.fn(),
      },
      budget: () => partialFake({}),
      audit,
      logger,
      policy: () => policy,
      rateLimit: () => undefined,
    });

  it("a read-only write with invalid arguments is PolicyDenied", async () => {
    const result = await dispatcherWith(parseActionPolicy(true, "")).dispatch("manage_project", {
      action: "delete",
    });

    expect(result.isError).toBe(true);
    expect(result._meta?.error).toMatchObject({ code: "PolicyDenied" });
  });

  it("a deny-listed action with invalid arguments is PolicyDenied; an unknown action stays an argument error", async () => {
    const dispatcher = dispatcherWith(parseActionPolicy(true, "manage_project.delete"));

    const denied = await dispatcher.dispatch("manage_project", { action: "delete" });
    const unknown = await dispatcher.dispatch("manage_project", { action: "no_such_action" });

    expect(denied._meta?.error).toMatchObject({ code: "PolicyDenied" });
    expect(unknown.isError).toBe(true);
    expect(unknown._meta?.error).not.toMatchObject({ code: "PolicyDenied" });
  });
});

describe("an unknown id is a typed NOT_FOUND refusal", () => {
  it("manage_project get on a node GitHub cannot resolve", async () => {
    const raw = Object.assign(new Error("Could not resolve to a node"), {
      errors: [
        {
          type: "NOT_FOUND",
          message: "Could not resolve to a node with the global id 'PVT_missing'",
        },
      ],
    });
    pms.projects.getProject.mockRejectedValue(
      mapErrorToMCPError(new GitHubErrorHandler().handleError(raw, "getProject"))
    );
    const dispatcher = new ToolDispatcher({
      registry: {
        getTool: (() => projectTool) as never,
        execute: (_name, args) => executeManageProject(args as never),
      },
      budget: () => partialFake({}),
      audit,
      logger,
      policy: () => ({ readOnly: false, deny: [] }),
      rateLimit: () => undefined,
    });

    const result = await dispatcher.dispatch("manage_project", {
      action: "get",
      projectId: "PVT_missing",
    });

    expect(result.isError).toBe(true);
    expect(result._meta?.error).toMatchObject({ code: "NOT_FOUND" });
    expect(result._meta?.error).not.toMatchObject({ code: MCPErrorCode.RESOURCE_NOT_FOUND });
    expect(JSON.stringify(result.content)).toContain("PVT_missing");
    if (projectTool.outputSchema) {
      expect(result.structuredContent).toMatchObject({
        ok: false,
        code: "NOT_FOUND",
        state: { hint: expect.stringContaining("PVT_missing") },
        nextActions: expect.any(Array),
      });
    }
  });
});
