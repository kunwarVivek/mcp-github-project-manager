import { describe, expect, it, vi } from "vitest";
import { ProjectScopeGuard } from "../../../../infrastructure/github/ProjectScopeGuard";
import type { ILogger } from "../../../../infrastructure/logger/index";
import { ToolDispatcher } from "../../../../infrastructure/mcp/ToolDispatcher";
import { createMutationAuditLog } from "../../../../infrastructure/observability/MutationAuditLog";
import { specToolDefinition } from "../../../../infrastructure/tools/compound/shared/spec";
import { manageProjectTool } from "../../../../infrastructure/tools/compound/tools/manage_project/schema";
import { partialFake } from "../../../helpers/aiFakes";

const project = specToolDefinition(manageProjectTool, {
  title: "Manage Project",
  description: "d",
  group: "core",
});

function setup() {
  const execute = vi.fn(async () => ({ ok: true }));
  const lookupOwner = vi.fn(
    async (id: string) => ({ P_mine: "test-owner", P_acme: "acme", P_evil: "evil" })[id]
  );
  const guard = new ProjectScopeGuard({
    lookupOwner,
    configuredOwner: () => "test-owner",
    allowList: () => ["acme/*"],
  });
  const dispatcher = new ToolDispatcher({
    registry: {
      getTool: ((name: string) => (name === "manage_project" ? project : undefined)) as never,
      execute,
    },
    budget: () => partialFake({}),
    audit: createMutationAuditLog({ enabled: false, path: "unused" }),
    logger: partialFake<ILogger>({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    policy: () => ({ readOnly: false, deny: [] }),
    rateLimit: () => undefined,
    projectScope: () => guard,
  });
  return { dispatcher, execute, lookupOwner };
}

describe("a call that names a project", () => {
  it("is refused PROJECT_NOT_ALLOWED, without reaching the executor, when a foreign owner holds it", async () => {
    const { dispatcher, execute } = setup();
    const result = await dispatcher.dispatch("manage_project", {
      action: "get",
      projectId: "P_evil",
    });
    expect(result.isError).toBe(true);
    expect(result._meta?.error).toMatchObject({
      code: "PROJECT_NOT_ALLOWED",
      owner: "evil",
      allowedOwners: ["test-owner", "acme"],
    });
    expect(JSON.stringify(result.content)).toContain("GITHUB_REPO_ALLOWLIST");
    expect(execute).not.toHaveBeenCalled();
  });

  it("executes when GITHUB_OWNER or an allow-list owner holds it", async () => {
    const { dispatcher, execute } = setup();
    for (const projectId of ["P_mine", "P_acme"]) {
      const result = await dispatcher.dispatch("manage_project", { action: "get", projectId });
      expect(result.isError, projectId).not.toBe(true);
    }
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("looks a project's owner up once: a second call makes no GraphQL request", async () => {
    const { dispatcher, lookupOwner } = setup();
    await dispatcher.dispatch("manage_project", { action: "get", projectId: "P_acme" });
    await dispatcher.dispatch("manage_project", { action: "get", projectId: "P_acme" });
    expect(lookupOwner).toHaveBeenCalledTimes(1);
  });

  it("refuses a foreign owner given for a project create, before any request", async () => {
    const { dispatcher, execute } = setup();
    const result = await dispatcher.dispatch("manage_project", {
      action: "create",
      title: "t",
      owner: "evil",
    });
    expect(result._meta?.error).toMatchObject({ code: "PROJECT_NOT_ALLOWED", owner: "evil" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("copy_from_template into a foreign targetOwner is refused PROJECT_NOT_ALLOWED and the executor never runs", async () => {
    const { dispatcher, execute } = setup();
    const result = await dispatcher.dispatch("manage_project", {
      action: "copy_from_template",
      projectId: "P_mine",
      title: "t",
      targetOwner: "evil",
    });
    expect(result._meta?.error).toMatchObject({ code: "PROJECT_NOT_ALLOWED", owner: "evil" });
    expect(execute).not.toHaveBeenCalled();
  });
});
