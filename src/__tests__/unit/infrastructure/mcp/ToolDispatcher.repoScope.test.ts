import { describe, expect, it, vi } from "vitest";
import { RepoNotAllowedError } from "../../../../infrastructure/github/RepoNotAllowedError";
import type { ILogger } from "../../../../infrastructure/logger/index";
import { ToolDispatcher } from "../../../../infrastructure/mcp/ToolDispatcher";
import { createMutationAuditLog } from "../../../../infrastructure/observability/MutationAuditLog";
import { specToolDefinition } from "../../../../infrastructure/tools/compound/shared/spec";
import { manageLabelsTool } from "../../../../infrastructure/tools/compound/tools/manage_labels/schema";
import { mapErrorToMCPError } from "../../../../services/utils/ErrorMapper";
import { partialFake } from "../../../helpers/aiFakes";

const labels = specToolDefinition(manageLabelsTool, {
  title: "Manage Labels",
  description: "d",
  group: "core",
});

/** Dispatches `manage_labels` against an executor that throws `thrown`, with `acme/other` allowed. */
async function dispatchThrowing(thrown: Error) {
  process.env.GITHUB_REPO_ALLOWLIST = "acme/other";
  try {
    const dispatcher = new ToolDispatcher({
      registry: {
        getTool: ((name: string) => (name === "manage_labels" ? labels : undefined)) as never,
        execute: vi.fn(async () => {
          throw thrown;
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
    return await dispatcher.dispatch("manage_labels", {
      action: "list",
      owner: "evil",
      repo: "secrets",
    });
  } finally {
    delete process.env.GITHUB_REPO_ALLOWLIST;
  }
}

describe("a call that targets a repository outside GITHUB_REPO_ALLOWLIST", () => {
  const expected = {
    code: "REPO_NOT_ALLOWED",
    repo: "evil/secrets",
    allowed: ["test-owner/test-repo", "acme/other"],
  };

  it("is an isError result with code REPO_NOT_ALLOWED, the repo and the allowed list", async () => {
    const result = await dispatchThrowing(
      new RepoNotAllowedError({ owner: "evil", repo: "secrets" })
    );

    expect(result.isError).toBe(true);
    expect(result._meta?.error).toMatchObject(expected);
    expect(JSON.stringify(result.content)).toContain("GITHUB_REPO_ALLOWLIST");
  });

  it("is the same answer when a service wrapped the refusal in a ToolFailure (safeCall)", async () => {
    // What a service really throws: GitHubIssueRepository raises RepoNotAllowedError and safeCall
    // wraps it, so the typed error is only the root cause of what reaches the dispatcher.
    const result = await dispatchThrowing(
      mapErrorToMCPError(new RepoNotAllowedError({ owner: "evil", repo: "secrets" }))
    );

    expect(result.isError).toBe(true);
    expect(result._meta?.error).toMatchObject(expected);
    expect(JSON.stringify(result.content)).toContain("GITHUB_REPO_ALLOWLIST");
  });
});
