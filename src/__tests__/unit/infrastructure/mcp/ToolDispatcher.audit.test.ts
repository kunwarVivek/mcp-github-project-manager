import { describe, expect, it, vi } from "vitest";
import type { ILogger } from "../../../../infrastructure/logger/index";
import { ToolDispatcher } from "../../../../infrastructure/mcp/ToolDispatcher";
import {
  type AuditSink,
  createMutationAuditLog,
  type MutationAuditRecord,
} from "../../../../infrastructure/observability/MutationAuditLog";
import { specToolDefinition } from "../../../../infrastructure/tools/compound/shared/spec";
import { manageLabelsTool } from "../../../../infrastructure/tools/compound/tools/manage_labels/schema";
import { partialFake } from "../../../helpers/aiFakes";

const labels = specToolDefinition(manageLabelsTool, {
  title: "Manage Labels",
  description: "d",
  group: "core",
});

function setup(execute: () => Promise<unknown>) {
  const records: MutationAuditRecord[] = [];
  const sink: AuditSink = {
    append: (record) => {
      records.push(record);
    },
    flush: async () => undefined,
    close: async () => undefined,
  };
  const dispatcher = new ToolDispatcher({
    registry: {
      getTool: ((name: string) => (name === "manage_labels" ? labels : undefined)) as never,
      execute,
    },
    budget: () => partialFake({}),
    audit: createMutationAuditLog({ enabled: true, path: "unused" }, sink),
    logger: partialFake<ILogger>({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    policy: () => ({ readOnly: false, deny: [] }),
    rateLimit: () => undefined,
  });
  return { dispatcher, records };
}

const create = { action: "create", name: "bug" };

describe("mutation audit outcome", () => {
  it("records a refused mutation ({ok:false}) as an error carrying its code", async () => {
    const { dispatcher, records } = setup(async () => ({
      ok: false,
      code: "LABEL_EXISTS",
      nextActions: [],
    }));

    const result = await dispatcher.dispatch("manage_labels", create);

    expect(result.isError).toBe(true);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ outcome: "error", error: "LABEL_EXISTS" });
  });

  it("records a successful mutation as success", async () => {
    const { dispatcher, records } = setup(async () => ({ ok: true, nextActions: [] }));

    await dispatcher.dispatch("manage_labels", create);

    expect(records[0]).toMatchObject({ outcome: "success" });
    expect(records[0]?.error).toBeUndefined();
  });

  it("still records a thrown error as an error", async () => {
    const { dispatcher, records } = setup(async () => {
      throw new Error("boom");
    });

    const result = await dispatcher.dispatch("manage_labels", create);

    expect(result.isError).toBe(true);
    expect(records[0]).toMatchObject({ outcome: "error", error: "boom" });
  });

  it("does not audit a read", async () => {
    const { dispatcher, records } = setup(async () => ({ items: [] }));

    await dispatcher.dispatch("manage_labels", { action: "list" });

    expect(records).toEqual([]);
  });
});
