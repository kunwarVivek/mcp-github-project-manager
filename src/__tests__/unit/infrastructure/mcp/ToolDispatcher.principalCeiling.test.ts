import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ILogger } from "../../../../infrastructure/logger/index";
import { runAsCaller } from "../../../../infrastructure/mcp/caller-context";
import { ToolDispatcher } from "../../../../infrastructure/mcp/ToolDispatcher";
import { createMutationAuditLog } from "../../../../infrastructure/observability/MutationAuditLog";
import type { ToolDefinition } from "../../../../infrastructure/tools/ToolValidator";
import { PrincipalBudgetExhaustedError } from "../../../../services/agent/AgentBudgetService";
import { partialFake } from "../../../helpers/aiFakes";

const aiGenerate = {
  name: "ai_generate",
  description: "d",
  schema: z.object({ action: z.string(), agentId: z.string().optional() }),
} as unknown as ToolDefinition<unknown>;

describe("the budget gate and the principal ceiling", () => {
  it("refuses with PRINCIPAL_BUDGET_EXHAUSTED before running the call, naming who can raise it", async () => {
    const execute = vi.fn(async () => ({ ok: true }));
    const dispatcher = new ToolDispatcher({
      registry: { getTool: (() => aiGenerate) as never, execute },
      budget: () =>
        partialFake({
          reserveSpend: vi.fn(async () => {
            throw new PrincipalBudgetExhaustedError("alice", 400_000, 400_000, 0);
          }),
          debitMeteredWithRetry: vi.fn(),
        }),
      audit: createMutationAuditLog(
        { enabled: true, path: "unused" },
        { append: () => undefined, flush: async () => undefined, close: async () => undefined }
      ),
      logger: partialFake<ILogger>({
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }),
      policy: () => ({ readOnly: false, deny: [] }),
      rateLimit: () => undefined,
      agentOwner: async () => ({ found: true, ownerPrincipal: "alice" }),
      orchestratorPrincipals: () => [],
      principalAgents: async () => ["a1"],
    });

    const result = await runAsCaller("alice", () =>
      dispatcher.dispatch("ai_generate", { action: "generate_prd" })
    );

    expect(result.isError).toBe(true);
    expect(result._meta?.error).toMatchObject({
      code: "PRINCIPAL_BUDGET_EXHAUSTED",
      agentId: "a1",
      principal: "alice",
      limit: 400_000,
      used: 400_000,
    });
    expect(JSON.stringify(result.content)).toContain("PRINCIPAL_BUDGET_TOKENS");
    expect(execute).not.toHaveBeenCalled();
  });
});
