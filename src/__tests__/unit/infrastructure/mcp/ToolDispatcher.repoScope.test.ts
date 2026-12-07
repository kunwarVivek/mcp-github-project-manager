import { describe, expect, it, vi } from "vitest";
import { RepoNotAllowedError } from "../../../../infrastructure/github/GitHubRepositoryFactory";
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

describe("a call that targets a repository outside GITHUB_REPO_ALLOWLIST", () => {
  it("is an isError result with code REPO_NOT_ALLOWED, the repo and the allowed list", async () => {
    process.env.GITHUB_REPO_ALLOWLIST = "acme/other";
    try {
      const dispatcher = new ToolDispatcher({
        registry: {
          getTool: ((name: string) => (name === "manage_labels" ? labels : undefined)) as never,
          execute: vi.fn(async () => {
            throw new RepoNotAllowedError({ owner: "evil", repo: "secrets" });
          }),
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

      const result = await dispatcher.dispatch("manage_labels", {
        action: "list",
        owner: "evil",
        repo: "secrets",
      });

      expect(result.isError).toBe(true);
      expect(result._meta?.error).toMatchObject({
        code: "REPO_NOT_ALLOWED",
        repo: "evil/secrets",
        allowed: ["test-owner/test-repo", "acme/other"],
      });
      expect(JSON.stringify(result.content)).toContain("GITHUB_REPO_ALLOWLIST");
    } finally {
      delete process.env.GITHUB_REPO_ALLOWLIST;
    }
  });
});
