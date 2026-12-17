import { beforeEach, describe, expect, it, type Mocked, vi } from "vitest";
import { ResourceStatus } from "../../../domain/resource-types";
import type { Issue, Sprint } from "../../../domain/types";
import type { GitHubRepositoryFactory } from "../../../infrastructure/github/GitHubRepositoryFactory";
import type { GitHubIssueRepository } from "../../../infrastructure/github/repositories/GitHubIssueRepository";
import type { GitHubSprintRepository } from "../../../infrastructure/github/repositories/GitHubSprintRepository";
import type { GitHubStatusUpdateRepository } from "../../../infrastructure/github/repositories/GitHubStatusUpdateRepository";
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
  /** Project status updates as GitHub keeps them: newest first, append-only. */
  let statusUpdates: Array<{
    body: string;
    startDate?: string;
    targetDate?: string;
  }>;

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
    status: "open",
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

    statusUpdates = [];
    const mockStatusRepo = {
      createStatusUpdate: vi.fn(
        async (
          _project: string,
          body: string,
          options?: { startDate?: string; targetDate?: string }
        ) => {
          statusUpdates.unshift({ body, ...options });
          return { id: `SU_${statusUpdates.length}` };
        }
      ),
      listStatusUpdates: vi.fn(async () => ({
        statusUpdates: [...statusUpdates],
        pageInfo: { hasNextPage: false },
        totalCount: statusUpdates.length,
      })),
    } as unknown as GitHubStatusUpdateRepository;

    // Create mock factory
    mockFactory = {
      createStatusUpdateRepository: vi.fn().mockReturnValue(mockStatusRepo),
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
      mockSprintRepo.getSprintItems.mockResolvedValue({
        items: items(["OPEN", "CLOSED", "CLOSED", "OPEN"]),
        truncated: false,
      });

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
      mockSprintRepo.getSprintItems.mockResolvedValue({
        items: items(["OPEN", "CLOSED"]),
        truncated: false,
      });
      mockIssueRepo.findById
        .mockResolvedValueOnce(mockIssue)
        .mockResolvedValueOnce(mockClosedIssue);

      const result = await service.getSprintMetrics("sprint-1", true, "PVT_1");

      expect(result.issues).toHaveLength(2);
      expect(mockIssueRepo.findById).toHaveBeenCalledWith("1");
    });

    it("should handle empty sprints correctly", async () => {
      mockSprintRepo.findById.mockResolvedValue({ ...mockSprint, issues: [] });
      mockSprintRepo.getSprintItems.mockResolvedValue({ items: [], truncated: false });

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

      expect(result).toEqual({ ...mockSprint, description: "" });
      expect(mockSprintRepo.getIssues).not.toHaveBeenCalled();
    });
  });

  describe("sprint goals", () => {
    const planned = { ...mockSprint, projectId: "PVT_1", issues: [] };
    const plan = (description: string) => ({
      sprint: {
        title: "Sprint 1",
        description,
        startDate: "2024-01-01",
        endDate: "2024-01-14",
        status: ResourceStatus.PLANNED,
        issues: [],
      },
      issueIds: [],
      projectId: "PVT_1",
    });

    it("a goal given at plan time is stored as a status update dated to the sprint and shown by get_current", async () => {
      mockSprintRepo.create.mockResolvedValue(planned);

      const result = await service.planSprint(plan("Ship checkout\nHalve p95 latency"));
      mockSprintRepo.findCurrent.mockResolvedValue(planned);
      const current = await service.getCurrentSprint(false, "PVT_1");

      expect(result.goalFailure).toBeUndefined();
      expect(statusUpdates).toHaveLength(1);
      expect(statusUpdates[0]).toMatchObject({ startDate: "2024-01-01", targetDate: "2024-01-14" });
      expect(current?.description).toBe("Ship checkout\nHalve p95 latency");
    });

    it("update with a description never fails for the documented field: it saves a newer goal that wins", async () => {
      mockSprintRepo.create.mockResolvedValue(planned);
      await service.planSprint(plan("Old goal"));
      mockSprintRepo.findById.mockResolvedValue(planned);

      const updated = await service.updateSprint({
        sprintId: "sprint-1",
        description: "New goal",
        projectId: "PVT_1",
      });
      mockSprintRepo.findCurrent.mockResolvedValue(planned);
      const current = await service.getCurrentSprint(false, "PVT_1");

      expect(updated.description).toBe("New goal");
      expect(mockSprintRepo.update).not.toHaveBeenCalled();
      expect(current?.description).toBe("New goal");
    });

    it("an empty description clears the goal", async () => {
      mockSprintRepo.create.mockResolvedValue(planned);
      await service.planSprint(plan("Old goal"));
      mockSprintRepo.findById.mockResolvedValue(planned);

      await service.updateSprint({ sprintId: "sprint-1", description: "", projectId: "PVT_1" });

      expect(await service.getSprintGoal("sprint-1", "PVT_1")).toBeUndefined();
    });

    it("a goal belongs to its sprint only", async () => {
      mockSprintRepo.create.mockResolvedValue(planned);
      await service.planSprint(plan("Sprint 1 goal"));

      expect(await service.getSprintGoal("sprint-2", "PVT_1")).toBeUndefined();
      expect(await service.getSprintGoal("sprint-1", "PVT_1")).toBe("Sprint 1 goal");
    });

    it("update changes title and goal together and returns the failure instead of success when the goal cannot be written", async () => {
      mockSprintRepo.update.mockResolvedValue({ ...planned, title: "Renamed" });
      (await mockFactory.createStatusUpdateRepository()).createStatusUpdate = vi
        .fn()
        .mockRejectedValue(new Error("FORBIDDEN"));

      const result = await service.updateSprint({
        sprintId: "sprint-1",
        title: "Renamed",
        description: "Goal",
        projectId: "PVT_1",
      });

      expect(result.title).toBe("Renamed");
      expect(result.goalFailure).toContain("FORBIDDEN");
    });

    it("list (detail) shows each sprint's own goal, from one scan of the status updates", async () => {
      const a = { ...planned, id: "a", title: "A" };
      const b = { ...planned, id: "b", title: "B" };
      const c = { ...planned, id: "c", title: "C" };
      mockSprintRepo.create.mockResolvedValueOnce(a).mockResolvedValueOnce(b);
      await service.planSprint(plan("Goal of A"));
      await service.planSprint(plan("Old goal of B"));
      mockSprintRepo.findById.mockResolvedValue(b);
      await service.updateSprint({ sprintId: "b", description: "Goal of B", projectId: "PVT_1" });
      mockSprintRepo.findAll.mockResolvedValue([a, b, c]);
      const statusRepo = mockFactory.createStatusUpdateRepository();
      vi.mocked(statusRepo.listStatusUpdates).mockClear();

      const page = await service.listSprintsPage({ projectId: "PVT_1", limit: 10, view: "detail" });

      expect(page.items.map((s) => s.description)).toEqual(["Goal of A", "Goal of B", ""]);
      expect(statusRepo.listStatusUpdates).toHaveBeenCalledTimes(1);
    });

    it("list (summary) does not scan the status updates", async () => {
      mockSprintRepo.findAll.mockResolvedValue([{ ...planned, id: "a" }]);
      const statusRepo = mockFactory.createStatusUpdateRepository();
      vi.mocked(statusRepo.listStatusUpdates).mockClear();

      await service.listSprintsPage({ projectId: "PVT_1", limit: 10, view: "summary" });

      expect(statusRepo.listStatusUpdates).not.toHaveBeenCalled();
    });

    it("list reports a goal it cannot read on every sprint instead of an empty or placeholder goal", async () => {
      mockSprintRepo.findAll.mockResolvedValue([{ ...planned, id: "a" }]);
      vi.mocked(mockFactory.createStatusUpdateRepository().listStatusUpdates).mockRejectedValueOnce(
        new Error("rate limited")
      );

      const page = await service.listSprintsPage({ projectId: "PVT_1", limit: 10, view: "detail" });

      expect(page.items[0]).toMatchObject({
        description: "",
        goalFailure: expect.stringContaining("rate limited"),
      });
    });

    it("update without a description still returns the stored goal", async () => {
      mockSprintRepo.create.mockResolvedValue(planned);
      await service.planSprint(plan("Keep this goal"));
      mockSprintRepo.update.mockResolvedValue({ ...planned, title: "Renamed" });

      const updated = await service.updateSprint({
        sprintId: "sprint-1",
        title: "Renamed",
        projectId: "PVT_1",
      });

      expect(updated.title).toBe("Renamed");
      expect(updated.description).toBe("Keep this goal");
    });

    it("get_current reports a goal it cannot read instead of silently showing none", async () => {
      mockSprintRepo.findCurrent.mockResolvedValue(planned);
      (await mockFactory.createStatusUpdateRepository()).listStatusUpdates = vi
        .fn()
        .mockRejectedValue(new Error("rate limited"));

      const current = await service.getCurrentSprint(false, "PVT_1");

      expect(current?.goalFailure).toContain("rate limited");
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

      expect(result).toEqual({ ...mockSprint, description: "Test sprint" });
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
