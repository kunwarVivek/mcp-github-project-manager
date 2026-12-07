import { beforeEach, describe, expect, it, vi } from "vitest";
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
    });

    expect(removeIssueBlocker).toHaveBeenCalledWith("I_blocked", "I_blocker");
    expect(result).toMatchObject({
      ok: true,
      data: { issueId: "I_blocked", blockingIssueId: "I_blocker", message: "Blocker removed" },
    });
  });

  it("remove_blocker is only callable with both issues", () => {
    const parsed = manageIssuesTool.schema.safeParse({
      action: "remove_blocker",
      issueId: "I_blocked",
    });

    expect(parsed.success).toBe(false);
  });
});
