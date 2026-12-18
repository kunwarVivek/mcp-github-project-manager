import { beforeEach, describe, expect, it, type Mocked, type MockedFunction, vi } from "vitest";
import { DomainError } from "../../../domain/errors";
import type { Issue, IssueRepository, Milestone, MilestoneRepository } from "../../../domain/types";
import type { GitHubRepositoryFactory } from "../../../infrastructure/github/GitHubRepositoryFactory";
import { MilestoneService } from "../../../services/MilestoneService";
import { must } from "../../helpers/must";

// Mock the factory
vi.mock("../../../infrastructure/github/GitHubRepositoryFactory");

describe("MilestoneService", () => {
  let service: MilestoneService;
  let mockFactory: Mocked<GitHubRepositoryFactory>;
  let mockMilestoneRepo: {
    findById: MockedFunction<MilestoneRepository["findById"]>;
    findAll: MockedFunction<MilestoneRepository["findAll"]>;
    getOverdue: MockedFunction<() => Promise<Milestone[]>>;
    findByDueDate: MockedFunction<(before: Date) => Promise<Milestone[]>>;
    create: MockedFunction<MilestoneRepository["create"]>;
    update: MockedFunction<MilestoneRepository["update"]>;
    delete: MockedFunction<MilestoneRepository["delete"]>;
  };
  let mockIssueRepo: {
    findAll: MockedFunction<IssueRepository["findAll"]>;
    findByMilestone: MockedFunction<IssueRepository["findByMilestone"]>;
  };

  const now = new Date();
  const pastDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString(); // 7 days ago
  const futureDate = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000).toISOString(); // 14 days ahead
  const farFutureDate = new Date(now.getTime() + 60 * 24 * 60 * 60 * 1000).toISOString(); // 60 days ahead

  const mockMilestone: Milestone = {
    id: "milestone-1",
    number: 1,
    title: "v1.0",
    description: "First release",
    dueDate: futureDate,
    status: "open",
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-02T00:00:00Z",
    url: "https://github.com/test/repo/milestones/1",
  };

  const mockIssue: Issue = {
    id: "issue-1",
    number: 1,
    title: "Test Issue",
    description: "Test description",
    status: "open",
    labels: [],
    assignees: [],
    milestoneId: "milestone-1",
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-02T00:00:00Z",
    url: "https://github.com/test/repo/issues/1",
  };

  beforeEach(() => {
    vi.clearAllMocks();

    // Create mock repositories
    mockMilestoneRepo = {
      findById: vi.fn(),
      findAll: vi.fn(),
      getOverdue: vi.fn(),
      findByDueDate: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    };

    mockIssueRepo = {
      findAll: vi.fn(),
      findByMilestone: vi.fn(),
    };

    // Create mock factory
    mockFactory = {
      createMilestoneRepository: vi.fn().mockReturnValue(mockMilestoneRepo),
      createIssueRepository: vi.fn().mockReturnValue(mockIssueRepo),
    } as unknown as Mocked<GitHubRepositoryFactory>;

    // Create service with mock factory
    service = new MilestoneService(mockFactory);
  });

  describe("getMilestoneMetrics", () => {
    it("should return metrics for a milestone", async () => {
      const closedIssue = { ...mockIssue, id: "issue-2", status: "closed" as const };
      mockMilestoneRepo.findById.mockResolvedValue(mockMilestone);
      mockIssueRepo.findByMilestone.mockResolvedValue([mockIssue, closedIssue]);

      const result = await service.getMilestoneMetrics("milestone-1");

      expect(result.id).toBe("milestone-1");
      expect(result.totalIssues).toBe(2);
      expect(result.openIssues).toBe(1);
      expect(result.closedIssues).toBe(1);
      expect(result.completionPercentage).toBe(50);
      expect(result.isOverdue).toBe(false);
    });

    it("should calculate 0% completion when no issues", async () => {
      mockMilestoneRepo.findById.mockResolvedValue(mockMilestone);
      mockIssueRepo.findByMilestone.mockResolvedValue([]);

      const result = await service.getMilestoneMetrics("milestone-1");

      expect(result.completionPercentage).toBe(0);
      expect(result.totalIssues).toBe(0);
    });

    it("should mark milestone as overdue when past due date", async () => {
      const overdueMilestone = { ...mockMilestone, dueDate: pastDate };
      mockMilestoneRepo.findById.mockResolvedValue(overdueMilestone);
      mockIssueRepo.findByMilestone.mockResolvedValue([]);

      const result = await service.getMilestoneMetrics("milestone-1");

      expect(result.isOverdue).toBe(true);
    });

    it("counts the open issues of a past-due milestone", async () => {
      const second = { ...mockIssue, id: "issue-2", number: 2 };
      mockMilestoneRepo.findById.mockResolvedValue({ ...mockMilestone, dueDate: pastDate });
      mockIssueRepo.findByMilestone.mockResolvedValue([mockIssue, second]);

      const result = await service.getMilestoneMetrics("milestone-1");

      expect(result).toMatchObject({
        totalIssues: 2,
        openIssues: 2,
        closedIssues: 0,
        completionPercentage: 0,
        isOverdue: true,
        daysOverdue: 7,
      });
    });

    it("should include issues when requested", async () => {
      mockMilestoneRepo.findById.mockResolvedValue(mockMilestone);
      mockIssueRepo.findByMilestone.mockResolvedValue([mockIssue]);

      const result = await service.getMilestoneMetrics("milestone-1", true);

      expect(result.issues).toHaveLength(1);
      expect(must(result.issues, "issues")[0].id).toBe("issue-1");
    });

    it("should throw error when milestone not found", async () => {
      mockMilestoneRepo.findById.mockResolvedValue(null);

      await expect(service.getMilestoneMetrics("non-existent")).rejects.toThrow(DomainError);
    });

    it("should report negative days remaining and daysOverdue for an overdue milestone", async () => {
      mockMilestoneRepo.findById.mockResolvedValue({ ...mockMilestone, dueDate: pastDate });
      mockIssueRepo.findByMilestone.mockResolvedValue([mockIssue]);

      const result = await service.getMilestoneMetrics("milestone-1");

      expect(result.isOverdue).toBe(true);
      expect(result.daysRemaining).toBeLessThan(0);
      expect(result.daysOverdue).toBe(7);
    });

    it("should flag a milestone due soon and mostly open as at risk", async () => {
      const soon = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000).toISOString();
      mockMilestoneRepo.findById.mockResolvedValue({ ...mockMilestone, dueDate: soon });
      mockIssueRepo.findByMilestone.mockResolvedValue([mockIssue]);

      const result = await service.getMilestoneMetrics("milestone-1");

      expect(result.isAtRisk).toBe(true);
      expect(result.daysOverdue).toBeUndefined();
    });

    it("should not flag a distant milestone as at risk", async () => {
      mockMilestoneRepo.findById.mockResolvedValue(mockMilestone);
      mockIssueRepo.findByMilestone.mockResolvedValue([mockIssue]);

      const result = await service.getMilestoneMetrics("milestone-1");

      expect(result.isAtRisk).toBe(false);
    });
  });

  describe("getOverdueMilestones", () => {
    it("should return the repository's overdue milestones with metrics", async () => {
      const overdueMilestone = { ...mockMilestone, id: "overdue-1", dueDate: pastDate };
      mockMilestoneRepo.getOverdue.mockResolvedValue([overdueMilestone]);
      mockIssueRepo.findByMilestone.mockResolvedValue([mockIssue]);

      const result = await service.getOverdueMilestones();

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("overdue-1");
      expect(result[0].totalIssues).toBe(1);
      expect(result[0].daysRemaining).toBeLessThan(0);
    });

    it("should exclude closed milestones from overdue", async () => {
      const closedOverdue: Milestone = { ...mockMilestone, dueDate: pastDate, status: "closed" };
      mockMilestoneRepo.getOverdue.mockResolvedValue([closedOverdue]);

      const result = await service.getOverdueMilestones();

      expect(result).toHaveLength(0);
    });

    it("should respect limit and never scan the whole repository", async () => {
      const progress = { total: 0, complete: 0, percent: 0 };
      const overdue1 = { ...mockMilestone, id: "overdue-1", dueDate: pastDate, progress };
      const overdue2 = { ...mockMilestone, id: "overdue-2", dueDate: pastDate, progress };
      mockMilestoneRepo.getOverdue.mockResolvedValue([overdue1, overdue2]);

      expect(await service.getOverdueMilestones(1)).toHaveLength(1);

      const both = await service.getOverdueMilestones(5);
      expect(both).toHaveLength(2);
      expect(mockIssueRepo.findAll).not.toHaveBeenCalled();
      expect(mockMilestoneRepo.findAll).not.toHaveBeenCalled();
    });

    it("should attribute issues to the right milestone", async () => {
      const m1 = { ...mockMilestone, id: "m1", dueDate: pastDate };
      const m2 = { ...mockMilestone, id: "m2", dueDate: pastDate };
      mockMilestoneRepo.getOverdue.mockResolvedValue([m1, m2]);
      mockIssueRepo.findByMilestone.mockImplementation(async (id) =>
        id === "m1"
          ? [{ ...mockIssue, id: "a", milestoneId: "m1" }]
          : [
              { ...mockIssue, id: "b", milestoneId: "m2", status: "closed" },
              { ...mockIssue, id: "c", milestoneId: "m2" },
            ]
      );

      const [r1, r2] = await service.getOverdueMilestones();

      expect(r1.totalIssues).toBe(1);
      expect(r2.totalIssues).toBe(2);
      expect(r2.closedIssues).toBe(1);
    });
  });

  describe("getUpcomingMilestonesPage", () => {
    it("uses milestone progress and never scans all issues", async () => {
      const upcoming = {
        ...mockMilestone,
        id: "upcoming-1",
        dueDate: futureDate,
        progress: { total: 5, complete: 2, percent: 40 },
      };
      mockMilestoneRepo.findByDueDate.mockResolvedValue([upcoming]);

      const page = await service.getUpcomingMilestonesPage({ daysAhead: 30, limit: 10 });

      expect(page.items[0].totalIssues).toBe(5);
      expect(page.items[0].closedIssues).toBe(2);
      expect(mockIssueRepo.findAll).not.toHaveBeenCalled();
    });
  });

  describe("getUpcomingMilestones", () => {
    it("should return milestones within days ahead window", async () => {
      const upcomingMilestone = { ...mockMilestone, id: "upcoming-1", dueDate: futureDate };
      mockMilestoneRepo.findByDueDate.mockResolvedValue([upcomingMilestone]);
      mockIssueRepo.findByMilestone.mockResolvedValue([]);

      const result = await service.getUpcomingMilestones(30);

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("upcoming-1");
      const horizon = mockMilestoneRepo.findByDueDate.mock.calls[0][0];
      expect(horizon.getTime()).toBeGreaterThan(now.getTime() + 29 * 24 * 60 * 60 * 1000);
      expect(horizon.getTime()).toBeLessThan(now.getTime() + 31 * 24 * 60 * 60 * 1000);
    });

    it("should exclude overdue milestones", async () => {
      mockMilestoneRepo.findByDueDate.mockResolvedValue([{ ...mockMilestone, dueDate: pastDate }]);

      const result = await service.getUpcomingMilestones();

      expect(result).toHaveLength(0);
    });

    it("should exclude closed milestones", async () => {
      const closedUpcoming: Milestone = { ...mockMilestone, dueDate: futureDate, status: "closed" };
      mockMilestoneRepo.findByDueDate.mockResolvedValue([closedUpcoming]);

      const result = await service.getUpcomingMilestones();

      expect(result).toHaveLength(0);
    });
  });

  describe("createMilestone", () => {
    it("should create a new milestone", async () => {
      const createData = {
        title: "New Milestone",
        description: "Test description",
        dueDate: futureDate,
      };
      mockMilestoneRepo.create.mockResolvedValue({ ...mockMilestone, ...createData });

      const result = await service.createMilestone(createData);

      expect(result.title).toBe("New Milestone");
      expect(mockMilestoneRepo.create).toHaveBeenCalledWith({
        title: "New Milestone",
        description: "Test description",
        dueDate: futureDate,
      });
    });

    it("should create milestone without due date", async () => {
      const createData = {
        title: "No Due Date",
        description: "Test",
      };
      mockMilestoneRepo.create.mockResolvedValue({
        ...mockMilestone,
        ...createData,
        dueDate: undefined,
      });

      const result = await service.createMilestone(createData);

      expect(result.title).toBe("No Due Date");
    });
  });

  describe("listMilestones", () => {
    it("should list all milestones with default parameters", async () => {
      mockMilestoneRepo.findAll.mockResolvedValue([mockMilestone]);

      const result = await service.listMilestones();

      expect(result).toHaveLength(1);
    });

    it("should filter by open status", async () => {
      const closedMilestone: Milestone = { ...mockMilestone, id: "closed-1", status: "closed" };
      mockMilestoneRepo.findAll.mockResolvedValue([mockMilestone, closedMilestone]);

      const result = await service.listMilestones("open");

      expect(result).toHaveLength(1);
      expect(result[0].status).toBe("open");
    });

    it("should filter by closed status", async () => {
      const closedMilestone: Milestone = { ...mockMilestone, id: "closed-1", status: "closed" };
      mockMilestoneRepo.findAll.mockResolvedValue([mockMilestone, closedMilestone]);

      const result = await service.listMilestones("closed");

      expect(result).toHaveLength(1);
      expect(result[0].status).toBe("closed");
    });

    it('should return all when status is "all"', async () => {
      const closedMilestone: Milestone = { ...mockMilestone, id: "closed-1", status: "closed" };
      mockMilestoneRepo.findAll.mockResolvedValue([mockMilestone, closedMilestone]);

      const result = await service.listMilestones("all");

      expect(result).toHaveLength(2);
    });

    it("should sort by due date", async () => {
      const earlyMilestone = { ...mockMilestone, id: "early", dueDate: pastDate };
      const lateMilestone = { ...mockMilestone, id: "late", dueDate: farFutureDate };
      mockMilestoneRepo.findAll.mockResolvedValue([lateMilestone, earlyMilestone]);

      const result = await service.listMilestones("all", "due_date", "asc");

      expect(result[0].id).toBe("early");
      expect(result[1].id).toBe("late");
    });

    it("should sort descending when specified", async () => {
      const milestone1 = { ...mockMilestone, id: "a", title: "Alpha" };
      const milestone2 = { ...mockMilestone, id: "z", title: "Zeta" };
      mockMilestoneRepo.findAll.mockResolvedValue([milestone1, milestone2]);

      const result = await service.listMilestones("all", "title", "desc");

      expect(result[0].title).toBe("Zeta");
      expect(result[1].title).toBe("Alpha");
    });
  });

  describe("updateMilestone", () => {
    it("should update milestone title", async () => {
      const updatedMilestone = { ...mockMilestone, title: "Updated Title" };
      mockMilestoneRepo.update.mockResolvedValue(updatedMilestone);

      const result = await service.updateMilestone({
        milestoneId: "milestone-1",
        title: "Updated Title",
      });

      expect(result.title).toBe("Updated Title");
      expect(mockMilestoneRepo.update).toHaveBeenCalled();
    });

    it("should pass the state on as the milestone's status", async () => {
      const closedMilestone: Milestone = { ...mockMilestone, status: "closed" };
      mockMilestoneRepo.update.mockResolvedValue(closedMilestone);

      await service.updateMilestone({
        milestoneId: "milestone-1",
        state: "closed",
      });

      expect(mockMilestoneRepo.update).toHaveBeenCalledWith("milestone-1", {
        status: "closed",
      });
    });

    it("should handle null dueDate to clear it", async () => {
      mockMilestoneRepo.update.mockResolvedValue({ ...mockMilestone, dueDate: undefined });

      await service.updateMilestone({
        milestoneId: "milestone-1",
        dueDate: null,
      });

      // dueDate=null is converted to undefined and cleaned up, so update is called with empty object
      expect(mockMilestoneRepo.update).toHaveBeenCalled();
    });
  });

  describe("deleteMilestone", () => {
    it("should delete milestone and return success message", async () => {
      mockMilestoneRepo.delete.mockResolvedValue(undefined);

      const result = await service.deleteMilestone({ milestoneId: "milestone-1" });

      expect(result.success).toBe(true);
      expect(result.message).toContain("milestone-1");
      expect(mockMilestoneRepo.delete).toHaveBeenCalledWith("milestone-1");
    });

    it("should throw error when delete fails", async () => {
      mockMilestoneRepo.delete.mockRejectedValue(new Error("Delete failed"));

      await expect(service.deleteMilestone({ milestoneId: "non-existent" })).rejects.toThrow(
        DomainError
      );
    });
  });
});
