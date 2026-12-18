import { beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubApiError } from "../../../../domain/errors";
import {
  executeManageIssues,
  manageIssuesTool,
} from "../../../../infrastructure/tools/compound/tools";

/**
 * `manage_issues remove_blocker` must answer with a payload.
 *
 * The service method resolves to `undefined`; passing that straight through
 * produced an MCP result with no content block at all, which the client
 * rejected as an invalid tools/call result even though the edge had been
 * removed on GitHub.
 */

const removeIssueBlocker = vi.fn();
const addIssueBlocker = vi.fn();

vi.mock("../../../../container", () => ({
  createProjectManagementService: vi.fn(() => ({
    issues: { removeIssueBlocker, addIssueBlocker },
  })),
}));

describe("manage_issues blocker actions", () => {
  beforeEach(() => {
    removeIssueBlocker.mockReset().mockResolvedValue(undefined);
    addIssueBlocker.mockReset();
  });

  it("remove_blocker removes the edge and returns a payload naming it", async () => {
    const result = await executeManageIssues({
      action: "remove_blocker",
      issueId: "I_blocked",
      blockingIssueId: "I_blocker",
      dryRun: false,
    });

    expect(removeIssueBlocker).toHaveBeenCalledWith("I_blocked", "I_blocker");
    expect(result).toMatchObject({
      ok: true,
      data: { issueId: "I_blocked", blockingIssueId: "I_blocker", message: "Blocker removed" },
    });
  });

  it("add_blocker that GitHub refuses as a cycle is a typed VALIDATION_FAILED with the edges to read", async () => {
    addIssueBlocker.mockRejectedValue(
      new GitHubApiError(
        "Validation error while executing GraphQL query: this dependency would create a cycle",
        422,
        "VALIDATION_FAILED"
      )
    );

    const result = await executeManageIssues({
      action: "add_blocker",
      issueId: "7",
      blockingIssueId: "8",
    });

    expect(result).toMatchObject({
      ok: false,
      code: "VALIDATION_FAILED",
      state: { message: expect.stringContaining("cycle"), hint: expect.stringContaining("cycle") },
      nextActions: [
        { tool: "manage_issues", args: { action: "list_dependencies", issueId: "8" } },
        { tool: "manage_issues", args: { action: "list_dependencies", issueId: "7" } },
      ],
    });
  });

  it("add_blocker rethrows a failure that is not a validation refusal", async () => {
    addIssueBlocker.mockRejectedValue(new Error("boom"));

    await expect(
      executeManageIssues({ action: "add_blocker", issueId: "7", blockingIssueId: "8" })
    ).rejects.toThrow("boom");
  });

  it("remove_blocker is only callable with both issues", () => {
    const parsed = manageIssuesTool.schema.safeParse({
      action: "remove_blocker",
      issueId: "I_blocked",
    });

    expect(parsed.success).toBe(false);
  });
});
