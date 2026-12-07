import { beforeEach, describe, expect, it, type Mocked, vi } from "vitest";
import { ResourceStatus } from "../../../domain/resource-types";
import type { Issue, Sprint } from "../../../domain/types";
import type { GitHubRepositoryFactory } from "../../../infrastructure/github/GitHubRepositoryFactory";
import type { GitHubIssueRepository } from "../../../infrastructure/github/repositories/GitHubIssueRepository";
import type { GitHubSprintRepository } from "../../../infrastructure/github/repositories/GitHubSprintRepository";
import { SprintPlanningService } from "../../../services/SprintPlanningService";

// Mock tsyringe decorators
vi.mock("tsyringe", () => ({
  injectable:
    () =>
    <T>(target: T) =>
      target,
  inject: () => () => undefined,
}));

describe("SprintPlanningService", () => {
  let service: SprintPlanningService;
  let mockFactory: Mocked<GitHubRepositoryFactory>;
  let mockSprintRepo: Mocked<GitHubSprintRepository>;
  let mockIssueRepo: Mocked<GitHubIssueRepository>;

  const mockSprint: Sprint = {
    id: "sprint-1",
    title: "Sprint 1",
    description: "First sprint",
    startDate: "2024-01-01",
    endDate: "2024-01-14",
    status: ResourceStatus.ACTIVE,
    issues: ["issue-1", "issue-2"],
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
  };

  const mockIssue: Issue = {
    id: "issue-1",
    number: 1,
    title: "Test Issue",
    description: "Test description",
    status: ResourceStatus.ACTIVE,
    labels: [],
    assignees: [],
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    url: "https://github.com/test-owner/test-repo/issues/1",
  };

  const mockClosedIssue: Issue = {
    ...mockIssue,
    id: "issue-2",
    number: 2,
    title: "Closed Issue",
    status: ResourceStatus.CLOSED,
    url: "https://github.com/test-owner/test-repo/issues/2",
  };

  beforeEach(() => {
    vi.clearAllMocks();

    // Create mock repositories
    mockSprintRepo = {
      findAll: vi.fn(),
      findById: vi.fn(),
      findCurrent: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      addIssue: vi.fn(),
      removeIssue: vi.fn(),
      addIssues: vi.fn(),
      removeIssues: vi.fn(),
      getSprintItems: vi.fn(),
      getIssues: vi.fn(),
    } as unknown as Mocked<GitHubSprintRepository>;

    mockIssueRepo = {
      findAll: vi.fn(),
      findById: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    } as unknown as Mocked<GitHubIssueRepository>;

    // Create mock factory
    mockFactory = {
      createSprintRepository: vi.fn().mockReturnValue(mockSprintRepo),
      createIssueRepository: vi.fn().mockReturnValue(mockIssueRepo),
      getConfig: vi.fn().mockReturnValue({ owner: "test-owner", repo: "test-repo" }),
    } as unknown as Mocked<GitHubRepositoryFactory>;

    // Create service with mock factory
    service = new SprintPlanningService(mockFactory);
  });

  describe("planSprint", () => {
    const plan = (overrides: Record<string, unknown> = {}) => ({
      sprint: {
        title: "Sprint 1",
        description: "Test sprint",
        startDate: "2024-01-01",
        endDate: "2024-01-14",
        status: ResourceStatus.PLANNED,
        issues: [],
      },
      issueIds: [1, 2],
      projectId: "PVT_1",
      ...overrides,
    });

    it("assigns the issues through the iteration field and never touches milestones", async () => {
      mockSprintRepo.create.mockResolvedValue({ ...mockSprint, issues: [] });
      mockSprintRepo.addIssues.mockResolvedValue({ succeeded: ["1", "2"], failed: [] });

      const result = await service.planSprint(plan());

      expect(mockSprintRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Sprint 1", projectId: "PVT_1" })
      );
      expect(mockSprintRepo.addIssues).toHaveBeenCalledWith("sprint-1", ["1", "2"], "PVT_1");
      expect(mockIssueRepo.update).not.toHaveBeenCalled();
      expect(result.issues).toEqual(["1", "2"]);
      expect(result.failedIssues).toEqual([]);
    });

    it("returns the issues that could not be assigned", async () => {
      mockSprintRepo.create.mockResolvedValue({ ...mockSprint, issues: [] });
      mockSprintRepo.addIssues.mockResolvedValue({
        succeeded: ["1"],
        failed: [{ issue: "2", reason: "Issue #2 not found" }],
      });

      const result = await service.planSprint(plan());

      expect(result.issues).toEqual(["1"]);
      expect(result.failedIssues).toEqual([{ issue: "2", reason: "Issue #2 not found" }]);
    });

    it("should throw ValidationError for invalid sprint data", async () => {
      const invalidData = {
        sprint: {
          title: "", // Invalid: empty title
          description: "Test",
          startDate: "2024-01-01",
          endDate: "2024-01-14",
        },
        issueIds: [],
      };

      await expect(service.planSprint(invalidData)).rejects.toThrow();
    });

    it("should throw ValidationError for invalid date format", async () => {
      const invalidData = {
        sprint: {
          title: "Sprint 1",
          description: "Test",
          startDate: "not-a-date",
          endDate: "2024-01-14",
        },
        issueIds: [],
      };

      await expect(service.planSprint(invalidData)).rejects.toThrow();
    });
  });

  describe("getSprintMetrics", () => {
    const items = (states: string[]) =>
      states.map((state, i) => ({
        itemId: `PVTI_${i}`,
        issueId: `I_${i}`,
        issueNumber: i + 1,
        state,
      }));

    it("derives totals from the real sprint items", async () => {
      mockSprintRepo.findById.mockResolvedValue(mockSprint);
      mockSprintRepo.getSprintItems.mockResolvedValue(items(["OPEN", "CLOSED", "CLOSED", "OPEN"]));

      const result = await service.getSprintMetrics("sprint-1", false, "PVT_1");

      expect(result).toEqual(
        expect.objectContaining({
          id: "sprint-1",
          totalIssues: 4,
          completedIssues: 2,
          remainingIssues: 2,
          completionPercentage: 50,
        })
      );
      expect(mockSprintRepo.getSprintItems).toHaveBeenCalledWith("sprint-1", "PVT_1");
      expect(mockIssueRepo.findById).not.toHaveBeenCalled();
    });

    it("should throw error when sprint not found", async () => {
      mockSprintRepo.findById.mockResolvedValue(null);

      await expect(service.getSprintMetrics("non-existent", false, "PVT_1")).rejects.toThrow();
    });

    it("should include issue details when requested", async () => {
      mockSprintRepo.findById.mockResolvedValue(mockSprint);
      mockSprintRepo.getSprintItems.mockResolvedValue(items(["OPEN", "CLOSED"]));
      mockIssueRepo.findById
        .mockResolvedValueOnce(mockIssue)
        .mockResolvedValueOnce(mockClosedIssue);

      const result = await service.getSprintMetrics("sprint-1", true, "PVT_1");

      expect(result.issues).toHaveLength(2);
      expect(mockIssueRepo.findById).toHaveBeenCalledWith("1");
    });

    it("should handle empty sprints correctly", async () => {
      mockSprintRepo.findById.mockResolvedValue({ ...mockSprint, issues: [] });
      mockSprintRepo.getSprintItems.mockResolvedValue([]);

      const result = await service.getSprintMetrics("sprint-1", false, "PVT_1");

      expect(result.totalIssues).toBe(0);
      expect(result.completionPercentage).toBe(0);
    });
  });

  describe("getCurrentSprint", () => {
    it("should return current active sprint", async () => {
      mockSprintRepo.findCurrent.mockResolvedValue(mockSprint);
      mockSprintRepo.getIssues.mockResolvedValue([mockIssue]);

      const result = await service.getCurrentSprint(true);

      expect(result).toBeDefined();
      expect(result?.id).toBe("sprint-1");
      expect(mockSprintRepo.getIssues).toHaveBeenCalledWith("sprint-1", undefined);
    });

    it("should return null when no current sprint", async () => {
      mockSprintRepo.findCurrent.mockResolvedValue(null);

      const result = await service.getCurrentSprint();

      expect(result).toBeNull();
    });

    it("should not fetch issues when includeIssues is false", async () => {
      mockSprintRepo.findCurrent.mockResolvedValue(mockSprint);

      const result = await service.getCurrentSprint(false);

      expect(result).toEqual(mockSprint);
      expect(mockSprintRepo.getIssues).not.toHaveBeenCalled();
    });
  });

  describe("addIssuesToSprint", () => {
    it("should add issues to the sprint in the given project", async () => {
      mockSprintRepo.addIssues.mockResolvedValue({ succeeded: ["3", "4"], failed: [] });

      const result = await service.addIssuesToSprint({
        sprintId: "sprint-1",
        issueIds: ["3", "4"],
        projectId: "PVT_1",
      });

      expect(result.success).toBe(true);
      expect(result.addedIssues).toBe(2);
      expect(mockSprintRepo.addIssues).toHaveBeenCalledWith("sprint-1", ["3", "4"], "PVT_1");
    });

    it("should report per-issue failures instead of success", async () => {
      mockSprintRepo.addIssues.mockResolvedValue({
        succeeded: ["3"],
        failed: [{ issue: "4", reason: "Failed to add" }],
      });

      const result = await service.addIssuesToSprint({
        sprintId: "sprint-1",
        issueIds: ["3", "4"],
        projectId: "PVT_1",
      });

      expect(result.success).toBe(false);
      expect(result.addedIssues).toBe(1);
      expect(result.failed).toEqual([{ issue: "4", reason: "Failed to add" }]);
    });
  });

  describe("removeIssuesFromSprint", () => {
    it("should remove issues from the sprint in the given project", async () => {
      mockSprintRepo.removeIssues.mockResolvedValue({ succeeded: ["1", "2"], failed: [] });

      const result = await service.removeIssuesFromSprint({
        sprintId: "sprint-1",
        issueIds: ["1", "2"],
        projectId: "PVT_1",
      });

      expect(result.success).toBe(true);
      expect(result.removedIssues).toBe(2);
      expect(mockSprintRepo.removeIssues).toHaveBeenCalledWith("sprint-1", ["1", "2"], "PVT_1");
    });

    it("should report per-issue failures instead of success", async () => {
      mockSprintRepo.removeIssues.mockResolvedValue({
        succeeded: ["1"],
        failed: [{ issue: "2", reason: "Failed to remove" }],
      });

      const result = await service.removeIssuesFromSprint({
        sprintId: "sprint-1",
        issueIds: ["1", "2"],
        projectId: "PVT_1",
      });

      expect(result.success).toBe(false);
      expect(result.removedIssues).toBe(1);
      expect(result.failed).toEqual([{ issue: "2", reason: "Failed to remove" }]);
    });
  });

  describe("createSprint", () => {
    it("should create a sprint in the named project without issue association", async () => {
      mockSprintRepo.create.mockResolvedValue(mockSprint);

      const result = await service.createSprint({
        title: "Sprint 1",
        description: "Test sprint",
        startDate: "2024-01-01",
        endDate: "2024-01-14",
        projectId: "PVT_1",
      });

      expect(result).toEqual(mockSprint);
      expect(mockSprintRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Sprint 1",
          status: ResourceStatus.PLANNED,
          projectId: "PVT_1",
        })
      );
      expect(mockSprintRepo.addIssues).not.toHaveBeenCalled();
    });

    it("should assign pre-defined issues through the project and surface failures", async () => {
      mockSprintRepo.create.mockResolvedValue({ ...mockSprint, issues: [] });
      mockSprintRepo.addIssues.mockResolvedValue({
        succeeded: ["1"],
        failed: [{ issue: "2", reason: "not found" }],
      });

      const result = await service.createSprint({
        title: "Sprint 1",
        description: "Test sprint",
        startDate: "2024-01-01",
        endDate: "2024-01-14",
        issueIds: ["1", "2"],
        projectId: "PVT_1",
      });

      expect(mockSprintRepo.addIssues).toHaveBeenCalledWith("sprint-1", ["1", "2"], "PVT_1");
      expect(result.issues).toEqual(["1"]);
      expect((result as Sprint & { failedIssues: unknown }).failedIssues).toEqual([
        { issue: "2", reason: "not found" },
      ]);
    });
  });

  describe("listSprints", () => {
    const sprints: Sprint[] = [
      mockSprint,
      { ...mockSprint, id: "sprint-2", status: ResourceStatus.PLANNED },
      { ...mockSprint, id: "sprint-3", status: ResourceStatus.COMPLETED },
    ];

    it('should return all sprints when status is "all"', async () => {
      mockSprintRepo.findAll.mockResolvedValue(sprints);

      const result = await service.listSprints("all");

      expect(result).toHaveLength(3);
    });

    it("should filter by planned status", async () => {
      mockSprintRepo.findAll.mockResolvedValue(sprints);

      const result = await service.listSprints("planned");

      expect(result).toHaveLength(1);
      expect(result[0].status).toBe(ResourceStatus.PLANNED);
    });

    it("should filter by active status", async () => {
      mockSprintRepo.findAll.mockResolvedValue(sprints);

      const result = await service.listSprints("active");

      expect(result).toHaveLength(1);
      expect(result[0].status).toBe(ResourceStatus.ACTIVE);
    });

    it("should filter by completed status", async () => {
      mockSprintRepo.findAll.mockResolvedValue(sprints);

      const result = await service.listSprints("completed");

      expect(result).toHaveLength(1);
      expect(result[0].status).toBe(ResourceStatus.COMPLETED);
    });
  });

  describe("updateSprint", () => {
    it("should update sprint properties", async () => {
      mockSprintRepo.update.mockResolvedValue({
        ...mockSprint,
        title: "Updated Sprint",
      });

      const result = await service.updateSprint({
        sprintId: "sprint-1",
        title: "Updated Sprint",
        projectId: "PVT_1",
      });

      expect(result.title).toBe("Updated Sprint");
      expect(mockSprintRepo.update).toHaveBeenCalledWith(
        "sprint-1",
        expect.objectContaining({ title: "Updated Sprint" }),
        "PVT_1"
      );
    });

    it("should convert status strings to ResourceStatus", async () => {
      mockSprintRepo.update.mockResolvedValue({
        ...mockSprint,
        status: ResourceStatus.COMPLETED,
      });

      await service.updateSprint({
        sprintId: "sprint-1",
        status: "completed",
        projectId: "PVT_1",
      });

      expect(mockSprintRepo.update).toHaveBeenCalledWith(
        "sprint-1",
        expect.objectContaining({ status: ResourceStatus.COMPLETED }),
        "PVT_1"
      );
    });
  });

  describe("findSprints", () => {
    it("should find sprints with filters", async () => {
      mockSprintRepo.findAll.mockResolvedValue([mockSprint]);

      const result = await service.findSprints({ status: ResourceStatus.ACTIVE });

      expect(result).toEqual([mockSprint]);
      expect(mockSprintRepo.findAll).toHaveBeenCalledWith(
        { status: ResourceStatus.ACTIVE },
        undefined
      );
    });

    it("should find all sprints without filters", async () => {
      mockSprintRepo.findAll.mockResolvedValue([mockSprint]);

      const result = await service.findSprints();

      expect(result).toEqual([mockSprint]);
      expect(mockSprintRepo.findAll).toHaveBeenCalledWith(undefined, undefined);
    });
  });
});
