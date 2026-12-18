import { describe, expect, it, vi } from "vitest";
import type { ILogger } from "../../../../infrastructure/logger/index";
import { ToolDispatcher } from "../../../../infrastructure/mcp/ToolDispatcher";
import { createMutationAuditLog } from "../../../../infrastructure/observability/MutationAuditLog";
import { ToolRegistry } from "../../../../infrastructure/tools/ToolRegistry";
import { partialFake } from "../../../helpers/aiFakes";

const env = vi.hoisted(() => ({ deny: "" }));
vi.mock("../../../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../env")>()),
  get MCP_DENY_ACTIONS() {
    return env.deny;
  },
}));

function construct(deny: string) {
  env.deny = deny;
  return new ToolDispatcher({
    registry: ToolRegistry.getInstance(),
    budget: () => partialFake({}),
    audit: createMutationAuditLog({ enabled: false, path: "unused" }),
    logger: partialFake<ILogger>({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    rateLimit: () => undefined,
  });
}

describe("MCP_DENY_ACTIONS entries", () => {
  it("a deny entry naming an unknown tool or action throws at construction", () => {
    expect(() => construct("manage_milestone.delete")).toThrow(/unknown tool "manage_milestone"/);
    expect(() => construct("manage_issues.remove")).toThrow(/unknown action "remove"/);
  });

  it("accepts a real action, a wildcard on a real tool,", () => {
    expect(() => construct("manage_issues.delete_comment,manage_releases.*")).not.toThrow();
  });
});

describe("MCP_DENY_ACTIONS a2a pseudo-tool", () => {
  it("accepts a2a.*, a2a.send_message and a2a.cancel_task, rejects an unknown a2a action", () => {
    expect(() => construct("a2a.*,a2a.send_message,a2a.cancel_task")).not.toThrow();
    expect(() => construct("a2a.fly")).toThrow(/unknown action "fly" for a2a/);
  });
});
