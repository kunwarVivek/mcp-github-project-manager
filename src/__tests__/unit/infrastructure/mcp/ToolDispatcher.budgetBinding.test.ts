import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ILogger } from "../../../../infrastructure/logger/index";
import { runAsCaller } from "../../../../infrastructure/mcp/caller-context";
import { ToolDispatcher } from "../../../../infrastructure/mcp/ToolDispatcher";
import {
  createMutationAuditLog,
  type MutationAuditRecord,
} from "../../../../infrastructure/observability/MutationAuditLog";
import type { ToolDefinition } from "../../../../infrastructure/tools/ToolValidator";
import { partialFake } from "../../../helpers/aiFakes";

const aiGenerate = {
  name: "ai_generate",
  description: "d",
  schema: z.object({ action: z.string(), agentId: z.string().optional() }),
} as unknown as ToolDefinition<unknown>;

function setup(options: { owned: string[] | Error; orchestrators?: string[] }) {
  const reserved: string[] = [];
  const release = vi.fn();
  const execute = vi.fn(async () => ({ ok: true }));
  const records: MutationAuditRecord[] = [];
  const dispatcher = new ToolDispatcher({
    registry: { getTool: (() => aiGenerate) as never, execute },
    budget: () =>
      partialFake({
        reserveSpend: vi.fn(async (id: string) => {
          reserved.push(id);
          return { release };
        }),
        debitMeteredWithRetry: vi.fn(),
      }),
    audit: createMutationAuditLog(
      { enabled: true, path: "unused" },
      {
        append: (r) => {
          records.push(r);
        },
        flush: async () => undefined,
        close: async () => undefined,
      }
    ),
    logger: partialFake<ILogger>({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    policy: () => ({ readOnly: false, deny: [] }),
    rateLimit: () => undefined,
    agentOwner: async () => ({ found: true, ownerPrincipal: "alice" }),
    orchestratorPrincipals: () => options.orchestrators ?? [],
    principalAgents: async () => {
      if (options.owned instanceof Error) throw options.owned;
      return options.owned;
    },
  });
  return { dispatcher, reserved, release, execute };
}

describe("the budget gate binds the acting agent server-side", () => {
  it("charges an unnamed AI call from a remote caller to the one agent its principal registered", async () => {
    const { dispatcher, reserved, release, execute } = setup({ owned: ["agent-alice"] });

    await runAsCaller("alice", () =>
      dispatcher.dispatch("ai_generate", { action: "generate_prd" })
    );

    expect(reserved).toEqual(["agent-alice"]);
    expect(execute).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it("releases the reservation even when the call throws", async () => {
    const { dispatcher, release, execute } = setup({ owned: ["agent-alice"] });
    execute.mockRejectedValueOnce(new Error("boom"));

    const result = await runAsCaller("alice", () =>
      dispatcher.dispatch("ai_generate", { action: "generate_prd" })
    );

    expect(result.isError).toBe(true);
    expect(release).toHaveBeenCalledOnce();
  });

  it("refuses an unnamed call from a principal with several agents: AgentIdRequired", async () => {
    const { dispatcher, execute } = setup({ owned: ["a1", "a2"] });

    const result = await runAsCaller("alice", () =>
      dispatcher.dispatch("ai_generate", { action: "generate_prd" })
    );

    expect(result._meta?.error).toMatchObject({ code: "AgentIdRequired" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("fails closed when the principal's agents cannot be read", async () => {
    const { dispatcher, execute } = setup({ owned: new Error("registry down") });

    const result = await runAsCaller("alice", () =>
      dispatcher.dispatch("ai_generate", { action: "generate_prd" })
    );

    expect(result._meta?.error).toMatchObject({ code: "BudgetUnverified" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("leaves an orchestrator unbound, and stdio (no principal) untouched", async () => {
    const orch = setup({ owned: ["x"], orchestrators: ["boss"] });
    await runAsCaller("boss", () => orch.dispatcher.dispatch("ai_generate", { action: "g" }));
    const stdio = setup({ owned: ["x"] });
    await stdio.dispatcher.dispatch("ai_generate", { action: "g" });

    expect(orch.reserved).toEqual([]);
    expect(stdio.reserved).toEqual([]);
  });
});
