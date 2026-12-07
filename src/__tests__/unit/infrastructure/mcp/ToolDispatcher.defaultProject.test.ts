import { beforeEach, describe, expect, it, vi } from "vitest";
import { partialFake } from "../../../helpers/aiFakes";

const config = vi.hoisted(() => ({ projectId: "" }));
vi.mock("../../../../env", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return new Proxy(actual, {
    get: (target, key) => (key === "PROJECT_ID" ? config.projectId : target[key as string]),
  });
});

import type { ILogger } from "../../../../infrastructure/logger/index";
import { ToolDispatcher } from "../../../../infrastructure/mcp/ToolDispatcher";
import { createMutationAuditLog } from "../../../../infrastructure/observability/MutationAuditLog";
import { nextAction } from "../../../../infrastructure/tools/compound/shared/contract";
import {
  describeActions,
  specToolDefinition,
} from "../../../../infrastructure/tools/compound/shared/spec";
import {
  agentManageTool,
  analyticsTool,
  manageProjectTool,
  manageSprintsTool,
} from "../../../../infrastructure/tools/compound/tools";

const logger = partialFake<ILogger>({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

const meta = { title: "t", description: "d", group: "core" as const };
const tools = Object.fromEntries(
  [agentManageTool, analyticsTool, manageProjectTool, manageSprintsTool].map((tool) => [
    tool.name,
    specToolDefinition(tool, meta),
  ])
);

function setup() {
  const execute = vi.fn(async (_tool: string, _args: unknown) => ({ ok: true }));
  const dispatcher = new ToolDispatcher({
    registry: { getTool: ((name: string) => tools[name]) as never, execute },
    budget: () => ({ assertCanSpend: vi.fn(), debitMeteredWithRetry: vi.fn() }) as never,
    audit: createMutationAuditLog(
      { enabled: false, path: "unused" },
      { append: () => undefined, flush: async () => undefined, close: async () => undefined }
    ),
    logger,
  });
  return { dispatcher, execute };
}

const errorCode = (result: { _meta?: Record<string, unknown> }) =>
  (result._meta?.error as { code?: string } | undefined)?.code;

describe("default project (PROJECT_ID)", () => {
  beforeEach(() => {
    config.projectId = "";
  });

  it.each([
    ["agent_manage", { action: "attention" }],
    ["manage_sprints", { action: "get_current" }],
    ["agent_manage", { action: "fleet_budget" }],
    ["analytics", { action: "project_summary" }],
  ])("%s %j runs against the default project when projectId is omitted", async (tool, args) => {
    config.projectId = "PVT_default";
    const { dispatcher, execute } = setup();

    const result = await dispatcher.dispatch(tool, args);

    expect(result.isError).toBeUndefined();
    expect(execute).toHaveBeenCalledWith(
      tool,
      expect.objectContaining({ projectId: "PVT_default" })
    );
  });

  it("an explicit projectId wins over the default", async () => {
    config.projectId = "PVT_default";
    const { dispatcher, execute } = setup();

    await dispatcher.dispatch("analytics", { action: "project_summary", projectId: "PVT_other" });

    expect(execute).toHaveBeenCalledWith(
      "analytics",
      expect.objectContaining({ projectId: "PVT_other" })
    );
  });

  it("without a default or a projectId fails PROJECT_REQUIRED naming PROJECT_ID and projectId", async () => {
    const { dispatcher, execute } = setup();

    const result = await dispatcher.dispatch("agent_manage", { action: "attention" });

    expect(result.isError).toBe(true);
    expect(errorCode(result)).toBe("PROJECT_REQUIRED");
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("PROJECT_ID");
    expect(text).toContain("projectId");
    expect(execute).not.toHaveBeenCalled();
  });

  it("a destructive action never falls back to the default project", async () => {
    config.projectId = "PVT_default";
    const { dispatcher, execute } = setup();

    const result = await dispatcher.dispatch("manage_project", { action: "delete" });

    expect(result.isError).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it("publishes projectId as optional where the default applies and required where it does not", () => {
    const attention = describeActions(agentManageTool).find((a) => a.action === "attention");
    expect(attention?.optional).toContain("projectId");
    expect(attention?.required).not.toContain("projectId");
    const del = describeActions(manageProjectTool).find((a) => a.action === "delete");
    expect(del?.required).toContain("projectId");
  });

  it("a recommended next call omits projectId when it is the default and keeps it otherwise", () => {
    config.projectId = "PVT_default";
    const sameAsDefault = nextAction(
      analyticsTool,
      { action: "project_summary", projectId: "PVT_default" },
      "r"
    );
    const other = nextAction(
      analyticsTool,
      { action: "project_summary", projectId: "PVT_other" },
      "r"
    );
    expect(sameAsDefault.args).toEqual({ action: "project_summary" });
    expect(other.args).toEqual({ action: "project_summary", projectId: "PVT_other" });
  });
});
