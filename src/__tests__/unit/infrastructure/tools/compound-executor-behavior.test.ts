import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  executeManageIssues,
  executeManageProject,
  executeManageSprints,
} from "../../../../infrastructure/tools/compound/tools";

const createIssueWithOutcome = vi.fn();
const updateProject = vi.fn();
const closeProject = vi.fn();
const reopenProject = vi.fn();
const deleteSprint = vi.fn();

vi.mock("../../../../container", () => ({
  createProjectManagementService: vi.fn(() => ({
    issues: { createIssueWithOutcome },
    projects: { updateProject, closeProject, reopenProject },
    sprints: { deleteSprint },
  })),
}));

let keySeed = 0;
const freshKey = () => `test-key-${process.pid}-${++keySeed}`;

const createdIssue = { id: "I_1", number: 1, title: "T", labels: [] };

describe("compound executors", () => {
  beforeEach(() => {
    createIssueWithOutcome.mockReset().mockResolvedValue({ issue: createdIssue });
    updateProject.mockReset().mockResolvedValue({ id: "P_1" });
    closeProject.mockReset().mockResolvedValue({ id: "P_1", closed: true });
    reopenProject.mockReset().mockResolvedValue({ id: "P_1", closed: false });
    deleteSprint.mockReset();
  });

  describe("idempotencyKey", () => {
    it("creates once and replays the first outcome for the same key and arguments", async () => {
      const idempotencyKey = freshKey();
      const args = { action: "create", title: "T", idempotencyKey } as const;

      const first = await executeManageIssues(args);
      const second = await executeManageIssues(args);

      expect(createIssueWithOutcome).toHaveBeenCalledTimes(1);
      expect(first).toMatchObject({ ok: true, data: createdIssue });
      expect(second).toMatchObject({ ok: true, data: createdIssue, replayed: true });
    });

    it("rejects a reused key with different arguments", async () => {
      const idempotencyKey = freshKey();
      await executeManageIssues({ action: "create", title: "A", idempotencyKey });

      await expect(
        executeManageIssues({ action: "create", title: "B", idempotencyKey })
      ).rejects.toThrow(/already used with different arguments/);
      expect(createIssueWithOutcome).toHaveBeenCalledTimes(1);
    });
  });

  describe("project state changes", () => {
    it("close and reopen are explicit actions; update never changes the state", async () => {
      await executeManageProject({ action: "close", projectId: "P_1" });
      await executeManageProject({ action: "reopen", projectId: "P_1" });

      expect(closeProject).toHaveBeenCalledWith("P_1");
      expect(reopenProject).toHaveBeenCalledWith("P_1");
      expect(updateProject).not.toHaveBeenCalled();
    });

    it("update with nothing to change is refused without calling GitHub", async () => {
      const result = await executeManageProject({ action: "update", projectId: "P_1" });

      expect(result).toMatchObject({ ok: false, code: "NOTHING_TO_UPDATE" });
      expect(updateProject).not.toHaveBeenCalled();
    });

    it("update sends only what the caller gave", async () => {
      await executeManageProject({ action: "update", projectId: "P_1", description: "short" });

      expect(updateProject).toHaveBeenCalledWith({
        projectId: "P_1",
        title: undefined,
        description: "short",
        visibility: undefined,
      });
    });
  });

  describe("sprint delete", () => {
    const deletion = {
      deleted: true,
      dryRun: false,
      sprintId: "S_1",
      title: "Sprint 1",
      assignedItems: 3,
      openItems: 1,
      message: "deleted",
    };

    it("refuses without confirm: true and says how to proceed", async () => {
      const result = (await executeManageSprints({
        action: "delete",
        sprintId: "S_1",
        projectId: "PVT_1",
      })) as { ok: boolean; code: string; nextActions: Array<{ args: Record<string, unknown> }> };

      expect(result).toMatchObject({ ok: false, code: "CONFIRMATION_REQUIRED" });
      expect(result.nextActions.map((n) => n.args)).toEqual([
        { action: "delete", projectId: "PVT_1", sprintId: "S_1", dryRun: true },
        { action: "delete", projectId: "PVT_1", sprintId: "S_1", confirm: true },
      ]);
      expect(deleteSprint).not.toHaveBeenCalled();
    });

    it("previews with dryRun and changes nothing", async () => {
      deleteSprint.mockResolvedValue({ ...deletion, deleted: false, dryRun: true });

      const result = await executeManageSprints({
        action: "delete",
        sprintId: "S_1",
        projectId: "PVT_1",
        dryRun: true,
      });

      expect(deleteSprint).toHaveBeenCalledWith({
        sprintId: "S_1",
        projectId: "PVT_1",
        dryRun: true,
      });
      expect(result).toMatchObject({ ok: true, data: { deleted: false, assignedItems: 3 } });
    });

    it("deletes when confirmed", async () => {
      deleteSprint.mockResolvedValue(deletion);

      const result = await executeManageSprints({
        action: "delete",
        sprintId: "S_1",
        projectId: "PVT_1",
        confirm: true,
      });

      expect(deleteSprint).toHaveBeenCalledWith({
        sprintId: "S_1",
        projectId: "PVT_1",
        dryRun: undefined,
      });
      expect(result).toMatchObject({ ok: true, data: { deleted: true } });
    });
  });
});
