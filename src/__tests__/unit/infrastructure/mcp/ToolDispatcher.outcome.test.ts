import { describe, expect, it, vi } from "vitest";
import type { ActionPolicy } from "../../../../domain/policy";
import type { ILogger } from "../../../../infrastructure/logger/index";
import { ToolDispatcher } from "../../../../infrastructure/mcp/ToolDispatcher";
import { createMutationAuditLog } from "../../../../infrastructure/observability/MutationAuditLog";
import { specToolDefinition } from "../../../../infrastructure/tools/compound/shared/spec";
import { manageLabelsTool } from "../../../../infrastructure/tools/compound/tools/manage_labels/schema";
import { partialFake } from "../../../helpers/aiFakes";

const labels = specToolDefinition(manageLabelsTool, {
  title: "Manage Labels",
  description: "d",
  group: "core",
});

function setup(result: unknown, policy: ActionPolicy = { readOnly: false, deny: [] }) {
  const execute = vi.fn(async () => result);
  const dispatcher = new ToolDispatcher({
    registry: {
      getTool: ((name: string) => (name === "manage_labels" ? labels : undefined)) as never,
      execute,
    },
    budget: () => partialFake({}),
    audit: createMutationAuditLog({ enabled: false, path: "unused" }),
    logger: partialFake<ILogger>({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    policy: () => policy,
    rateLimit: () => undefined,
  });
  return { dispatcher, execute };
}

describe("ActionOutcome results", () => {
  it("returns {ok:false, code} as an error with the code in _meta.error.code", async () => {
    const { dispatcher } = setup({
      ok: false,
      code: "NO_TASK_AVAILABLE",
      nextActions: [],
    });

    const result = await dispatcher.dispatch("manage_labels", { action: "list" });

    expect(result.isError).toBe(true);
    expect(result._meta?.error).toMatchObject({ code: "NO_TASK_AVAILABLE" });
    expect(JSON.stringify(result.content)).toContain("NO_TASK_AVAILABLE");
  });

  it("leaves {ok:true} untouched", async () => {
    const { dispatcher } = setup({ ok: true, data: { name: "bug" }, nextActions: [] });

    const result = await dispatcher.dispatch("manage_labels", {
      action: "create",
      name: "bug",
    });

    expect(result.isError).toBeUndefined();
    expect(result._meta?.error).toBeUndefined();
  });

  it("does not mistake a plain result that merely has a code field for a failure", async () => {
    const { dispatcher } = setup({ items: [], code: "x" });

    const result = await dispatcher.dispatch("manage_labels", { action: "list" });

    expect(result.isError).toBeUndefined();
  });
});

describe("read-only mode uses the declared effects of a spec tool", () => {
  const readOnly: ActionPolicy = { readOnly: true, deny: [] };

  it("blocks manage_labels.create without executing it", async () => {
    const { dispatcher, execute } = setup({ ok: true, nextActions: [] }, readOnly);

    const result = await dispatcher.dispatch("manage_labels", { action: "create", name: "bug" });

    expect(result.isError).toBe(true);
    expect(result._meta?.error).toMatchObject({ code: "PolicyDenied", effect: "write" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("allows manage_labels.list", async () => {
    const { dispatcher, execute } = setup({ items: [] }, readOnly);

    const result = await dispatcher.dispatch("manage_labels", { action: "list" });

    expect(result.isError).toBeUndefined();
    expect(execute).toHaveBeenCalledOnce();
  });
});
