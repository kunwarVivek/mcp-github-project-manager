import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { ProjectWorkflow, ProjectWorkflowRepository } from "../../../domain/automation-types";
import { ResourceNotFoundError } from "../../../domain/errors";
import type { ProjectRepository } from "../../../domain/types";
import { ProjectAutomationService } from "../../../services/ProjectAutomationService";

const PROJECT_ID = "PVT_kwDOLhQ7gc4AOEbH";
const WORKFLOW_ID = "PVW_kwDOLhQ7gc4AOEbH";

const workflow: ProjectWorkflow = {
  id: WORKFLOW_ID,
  name: "Auto-add issues",
  number: 3,
  enabled: true,
  projectId: PROJECT_ID,
  createdAt: new Date("2025-01-01T00:00:00Z"),
  updatedAt: new Date("2025-02-01T00:00:00Z"),
};

describe("ProjectAutomationService", () => {
  let workflowRepo: {
    findById: Mock;
    findPageByProject: Mock;
    delete: Mock;
  };
  let projectRepo: { findById: Mock };
  let service: ProjectAutomationService;

  beforeEach(() => {
    vi.clearAllMocks();

    workflowRepo = {
      findById: vi.fn(),
      findPageByProject: vi.fn(),
      delete: vi.fn(),
    };
    projectRepo = {
      findById: vi.fn().mockResolvedValue({ id: PROJECT_ID, fields: [] }),
    };

    service = new ProjectAutomationService(
      workflowRepo as unknown as ProjectWorkflowRepository,
      projectRepo as unknown as ProjectRepository,
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    );
  });

  describe("listWorkflowsPage", () => {
    const connection = (
      nodes: ProjectWorkflow[],
      hasNextPage = false,
      endCursor: string | null = null
    ) => ({
      nodes,
      pageInfo: { hasNextPage, endCursor },
      totalCount: nodes.length + (hasNextPage ? 1 : 0),
    });

    it("returns serialised workflows and a cursor for the next page", async () => {
      workflowRepo.findPageByProject.mockResolvedValue(connection([workflow], true, "c1"));

      const page = await service.listWorkflowsPage(PROJECT_ID, { limit: 1 });

      expect(page.items).toEqual([
        {
          id: WORKFLOW_ID,
          name: "Auto-add issues",
          number: 3,
          enabled: true,
          projectId: PROJECT_ID,
          createdAt: "2025-01-01T00:00:00.000Z",
          updatedAt: "2025-02-01T00:00:00.000Z",
        },
      ]);
      expect(page.pageInfo.hasMore).toBe(true);
      expect(page.pageInfo.nextCursor).toBeDefined();
      expect(workflowRepo.findPageByProject).toHaveBeenCalledWith(PROJECT_ID, {
        limit: 1,
        after: undefined,
      });
    });

    it("follows the cursor to the next page without re-verifying the project", async () => {
      workflowRepo.findPageByProject.mockResolvedValueOnce(connection([workflow], true, "c1"));
      const first = await service.listWorkflowsPage(PROJECT_ID, { limit: 1 });
      workflowRepo.findPageByProject.mockResolvedValueOnce(connection([workflow]));
      projectRepo.findById.mockClear();

      const second = await service.listWorkflowsPage(PROJECT_ID, {
        limit: 1,
        cursor: first.pageInfo.nextCursor,
      });

      expect(workflowRepo.findPageByProject).toHaveBeenLastCalledWith(PROJECT_ID, {
        limit: 1,
        after: "c1",
      });
      expect(second.pageInfo.hasMore).toBe(false);
      expect(projectRepo.findById).not.toHaveBeenCalled();
    });

    it("fails when the project does not exist", async () => {
      projectRepo.findById.mockResolvedValue(null);

      await expect(service.listWorkflowsPage(PROJECT_ID)).rejects.toThrow(
        `project with ID ${PROJECT_ID} not found`
      );
      expect(workflowRepo.findPageByProject).not.toHaveBeenCalled();
    });

    it("rejects a missing project id", async () => {
      await expect(service.listWorkflowsPage("")).rejects.toThrow("Project ID is required");
      expect(workflowRepo.findPageByProject).not.toHaveBeenCalled();
    });
  });

  describe("getWorkflowById", () => {
    it("returns the workflow", async () => {
      workflowRepo.findById.mockResolvedValue(workflow);

      await expect(service.getWorkflowById(WORKFLOW_ID)).resolves.toEqual(workflow);
    });

    it("fails for an unknown workflow id", async () => {
      workflowRepo.findById.mockResolvedValue(null);

      await expect(service.getWorkflowById(WORKFLOW_ID)).rejects.toThrow(
        `workflow with ID ${WORKFLOW_ID} not found`
      );
      await expect(service.getWorkflowById(WORKFLOW_ID)).rejects.toBeInstanceOf(
        ResourceNotFoundError
      );
    });

    it("rejects a missing workflow id", async () => {
      await expect(service.getWorkflowById("")).rejects.toThrow("Workflow ID is required");
      expect(workflowRepo.findById).not.toHaveBeenCalled();
    });
  });

  describe("deleteWorkflow", () => {
    it("deletes the workflow and reports what was deleted", async () => {
      workflowRepo.findById.mockResolvedValue(workflow);
      workflowRepo.delete.mockResolvedValue(undefined);

      const result = await service.deleteWorkflow(WORKFLOW_ID);

      expect(result).toMatchObject({ ok: true, value: { deleted: true, dryRun: false } });
      expect(workflowRepo.delete).toHaveBeenCalledWith(WORKFLOW_ID);
    });

    it("a dry run reports the workflow and deletes nothing", async () => {
      workflowRepo.findById.mockResolvedValue(workflow);

      const result = await service.deleteWorkflow(WORKFLOW_ID, { dryRun: true });

      expect(result).toMatchObject({
        ok: true,
        value: { deleted: false, dryRun: true, workflow: { id: WORKFLOW_ID } },
      });
      expect(workflowRepo.delete).not.toHaveBeenCalled();
    });

    it("refuses an unknown workflow with NOT_FOUND instead of deleting blindly", async () => {
      workflowRepo.findById.mockResolvedValue(null);

      const result = await service.deleteWorkflow(WORKFLOW_ID);

      expect(result).toMatchObject({ ok: false, code: "NOT_FOUND" });
      expect(workflowRepo.delete).not.toHaveBeenCalled();
    });

    it("surfaces repository failures", async () => {
      workflowRepo.findById.mockResolvedValue(workflow);
      workflowRepo.delete.mockRejectedValue(new Error("Could not resolve to a node"));

      await expect(service.deleteWorkflow(WORKFLOW_ID)).rejects.toThrow(
        "Could not resolve to a node"
      );
    });

    it("rejects a missing workflow id", async () => {
      await expect(service.deleteWorkflow("")).rejects.toThrow("Workflow ID is required");
      expect(workflowRepo.delete).not.toHaveBeenCalled();
    });
  });

  describe("tool-facing adapters", () => {
    it("serialises a workflow with ISO timestamps", async () => {
      workflowRepo.findById.mockResolvedValue(workflow);

      await expect(service.getWorkflowDTO(WORKFLOW_ID)).resolves.toEqual({
        id: WORKFLOW_ID,
        name: "Auto-add issues",
        number: 3,
        enabled: true,
        projectId: PROJECT_ID,
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-02-01T00:00:00.000Z",
      });
    });
  });
});
