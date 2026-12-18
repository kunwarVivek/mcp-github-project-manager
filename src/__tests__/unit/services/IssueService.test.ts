import { beforeEach, describe, expect, it, type Mocked, vi } from "vitest";
import { UnknownIssueTypeError } from "../../../domain/errors";
import type { Issue } from "../../../domain/types";
import type { GitHubRepositoryFactory } from "../../../infrastructure/github/GitHubRepositoryFactory";
import type { GitHubDraftIssueRepository } from "../../../infrastructure/github/repositories/GitHubDraftIssueRepository";
import type { GitHubIssueCommentRepository } from "../../../infrastructure/github/repositories/GitHubIssueCommentRepository";
import type { GitHubIssueRepository } from "../../../infrastructure/github/repositories/GitHubIssueRepository";
import { IssueService } from "../../../services/IssueService";

// Mock tsyringe decorators
vi.mock("tsyringe", () => ({
  injectable:
    () =>
    <T>(target: T) =>
      target,
  inject: () => () => undefined,
}));

describe("IssueService", () => {
  let service: IssueService;
  let mockFactory: Mocked<GitHubRepositoryFactory>;
  let mockIssueRepo: Mocked<GitHubIssueRepository>;
  let mockCommentRepo: Mocked<GitHubIssueCommentRepository>;
  let mockDraftRepo: Mocked<GitHubDraftIssueRepository>;

  const mockIssue: Issue = {
    id: "issue-1",
    number: 1,
    title: "Test Issue",
    description: "Test description",
    status: "open",
    labels: ["bug", "priority:high"],
    assignees: ["user1"],
    milestoneId: "milestone-1",
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    url: "https://github.com/test-owner/test-repo/issues/1",
  };

  const mockClosedIssue: Issue = {
    ...mockIssue,
    id: "issue-2",
    number: 2,
    title: "Closed Issue",
    status: "closed",
    url: "https://github.com/test-owner/test-repo/issues/2",
  };

  beforeEach(() => {
    vi.clearAllMocks();

    // Create mock repositories
    mockIssueRepo = {
      findAll: vi.fn(),
      findPage: vi.fn(),
      findById: vi.fn(),
      findByMilestone: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    } as unknown as Mocked<GitHubIssueRepository>;

    mockCommentRepo = {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      list: vi.fn(),
    } as unknown as Mocked<GitHubIssueCommentRepository>;

    mockDraftRepo = {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    } as unknown as Mocked<GitHubDraftIssueRepository>;

    mockFactory = {
      createIssueRepository: vi.fn().mockReturnValue(mockIssueRepo),
      createIssueCommentRepository: vi.fn().mockReturnValue(mockCommentRepo),
      createDraftIssueRepository: vi.fn().mockReturnValue(mockDraftRepo),
    } as unknown as Mocked<GitHubRepositoryFactory>;

    service = new IssueService(mockFactory);
  });

  describe("createIssue", () => {
    it("should create an issue and return plain Issue object", async () => {
      mockIssueRepo.create.mockResolvedValue(mockIssue);

      const result = await service.createIssue({
        title: "Test Issue",
        description: "Test description",
        labels: ["bug"],
        priority: "high",
      });

      // Services now return plain objects for MCP compatibility
      expect(result).toEqual(mockIssue);
      expect(mockIssueRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Test Issue",
          labels: ["bug", "priority:high"],
        })
      );
    });

    it("should create an issue without optional fields", async () => {
      const simpleIssue: Issue = {
        ...mockIssue,
        labels: [],
        assignees: [],
        milestoneId: undefined,
      };
      mockIssueRepo.create.mockResolvedValue(simpleIssue);

      const result = await service.createIssue({
        title: "Simple Issue",
        description: "Simple description",
      });

      // Services now return plain objects for MCP compatibility
      expect(result).toEqual(simpleIssue);
      expect(result.labels).toEqual([]);
    });
  });

  describe("createIssue issue type", () => {
    const nativeBug = { id: "IT_1", name: "Bug" };

    it("sets the native issue type instead of adding a type label", async () => {
      mockIssueRepo.create.mockResolvedValue({ ...mockIssue, labels: [] });
      const setIssueType = vi.fn().mockResolvedValue(nativeBug);
      Object.assign(mockIssueRepo, {
        resolveIssueType: vi.fn().mockResolvedValue(nativeBug),
        setIssueType,
      });

      const result = await service.createIssue({
        title: "Crash",
        description: "d",
        type: "Bug",
      });

      expect(mockIssueRepo.create).toHaveBeenCalledWith(expect.objectContaining({ labels: [] }));
      expect(setIssueType).toHaveBeenCalledWith("1", "IT_1");
      expect(result.issueTypeName).toBe("Bug");
      expect(result.labels).toEqual([]);
    });

    it("refuses an unknown type before the issue is created: nothing is written", async () => {
      const setIssueType = vi.fn();
      Object.assign(mockIssueRepo, {
        resolveIssueType: vi
          .fn()
          .mockRejectedValue(new UnknownIssueTypeError("Chore", ["Task", "Bug"])),
        setIssueType,
      });

      await expect(
        service.createIssueWithOutcome({ title: "t", description: "d", type: "Chore" })
      ).rejects.toThrow(/Unknown issue type "Chore"\. Available issue types: Task, Bug/);

      expect(mockIssueRepo.create).not.toHaveBeenCalled();
      expect(setIssueType).not.toHaveBeenCalled();
    });

    it("writes the type of an update before the issue, so a refused type changes nothing", async () => {
      mockIssueRepo.findById.mockResolvedValue(mockIssue);
      Object.assign(mockIssueRepo, {
        setIssueType: vi.fn().mockRejectedValue(new UnknownIssueTypeError("Chore", ["Task"])),
      });

      await expect(service.updateIssue("1", { title: "new", type: "Chore" })).rejects.toThrow(
        /Unknown issue type "Chore"/
      );
      expect(mockIssueRepo.update).not.toHaveBeenCalled();
    });

    it("names the created issue when the type write fails", async () => {
      mockIssueRepo.create.mockResolvedValue({ ...mockIssue, number: 42 });
      Object.assign(mockIssueRepo, {
        resolveIssueType: vi.fn().mockResolvedValue(nativeBug),
        setIssueType: vi.fn().mockRejectedValue(new Error("Bad credentials")),
      });

      await expect(
        service.createIssue({ title: "t", description: "d", type: "Bug" })
      ).rejects.toThrow(/Issue #42 was created but setting its type/);
    });
  });

  describe("listIssues", () => {
    const page = (issues: Issue[], totalCount = issues.length) => ({
      issues,
      totalCount,
      truncated: totalCount > issues.length,
    });

    it("should return plain Issue array", async () => {
      mockIssueRepo.findPage.mockResolvedValue(page([mockIssue, mockClosedIssue]));

      const result = await service.listIssues({ status: "all" });

      expect(result).toEqual([mockIssue, mockClosedIssue]);
    });

    it("should push status, labels, assignee, milestone, sort and limit to GitHub", async () => {
      mockIssueRepo.findPage.mockResolvedValue(page([]));

      await service.listIssues({
        status: "closed",
        labels: ["bug"],
        assignee: "user1",
        milestone: "M_1",
        sort: "updated",
        direction: "asc",
        limit: 250,
      });

      expect(mockIssueRepo.findPage).toHaveBeenCalledWith({
        state: "closed",
        labels: ["bug"],
        assignee: "user1",
        milestoneId: "M_1",
        sort: "updated",
        direction: "asc",
        limit: 250,
      });
    });

    it("should default to open issues, newest first, 30 at a time", async () => {
      mockIssueRepo.findPage.mockResolvedValue(page([]));

      await service.listIssues();

      expect(mockIssueRepo.findPage).toHaveBeenCalledWith(
        expect.objectContaining({ state: "open", sort: "created", direction: "desc", limit: 30 })
      );
    });

    it("should ask for every status when status is all", async () => {
      mockIssueRepo.findPage.mockResolvedValue(page([]));

      await service.listIssues({ status: "all" });

      expect(mockIssueRepo.findPage).toHaveBeenCalledWith(
        expect.objectContaining({ state: "all" })
      );
    });

    it("listIssuesPage should report totalCount and truncated", async () => {
      mockIssueRepo.findPage.mockResolvedValue(page([mockIssue], 450));

      const result = await service.listIssuesPage({ limit: 1 });

      expect(result).toEqual({ issues: [mockIssue], totalCount: 450, truncated: true });
    });
  });

  describe("getIssue", () => {
    it("should return plain Issue object when found", async () => {
      mockIssueRepo.findById.mockResolvedValue(mockIssue);

      const result = await service.getIssue("issue-1");

      // Services now return plain objects for MCP compatibility
      expect(result).toEqual(mockIssue);
    });

    it("should return null when not found", async () => {
      mockIssueRepo.findById.mockResolvedValue(null);

      const result = await service.getIssue("non-existent");

      expect(result).toBeNull();
    });
  });

  describe("updateIssue", () => {
    it("should update issue and return plain Issue object", async () => {
      const updatedIssue: Issue = {
        ...mockIssue,
        title: "Updated Issue",
      };
      mockIssueRepo.update.mockResolvedValue(updatedIssue);

      const result = await service.updateIssue("issue-1", {
        title: "Updated Issue",
      });

      // Services now return plain objects for MCP compatibility
      expect(result.title).toBe("Updated Issue");
      expect(result).toEqual(updatedIssue);
    });

    it("should handle status updates", async () => {
      mockIssueRepo.update.mockResolvedValue(mockClosedIssue);

      const result = await service.updateIssue("issue-1", {
        status: "closed",
      });

      expect(result.status).toBe("closed");
    });

    it("should handle milestone removal", async () => {
      const issueWithoutMilestone: Issue = {
        ...mockIssue,
        milestoneId: undefined,
      };
      mockIssueRepo.update.mockResolvedValue(issueWithoutMilestone);

      const result = await service.updateIssue("issue-1", {
        milestoneId: null,
      });

      expect(result.milestoneId).toBeUndefined();
      expect(mockIssueRepo.update).toHaveBeenCalledWith("issue-1", { milestoneId: null });
    });

    it("passes an empty description through so it clears the body", async () => {
      mockIssueRepo.update.mockResolvedValue(mockIssue);

      await service.updateIssue("issue-1", { description: "" });

      expect(mockIssueRepo.update).toHaveBeenCalledWith("issue-1", { description: "" });
    });
  });

  describe("issue comments", () => {
    const comment = {
      id: 1,
      body: "Test comment",
      user: "user1",
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    };

    it("creates, updates and lists comments through the repository", async () => {
      mockCommentRepo.create.mockResolvedValue(comment);
      mockCommentRepo.update.mockResolvedValue(comment);
      mockCommentRepo.list.mockResolvedValue([comment]);

      expect(await service.createIssueComment({ issueNumber: 1, body: "Test comment" })).toEqual(
        comment
      );
      expect(mockCommentRepo.create).toHaveBeenCalledWith(1, "Test comment");

      expect(await service.updateIssueComment({ commentId: 1, body: "Test comment" })).toEqual(
        comment
      );
      expect(mockCommentRepo.update).toHaveBeenCalledWith(1, "Test comment");

      expect(await service.listIssueComments({ issueNumber: 1 })).toEqual([comment]);
      expect(mockCommentRepo.list).toHaveBeenLastCalledWith(1, 30);
      await service.listIssueComments({ issueNumber: 1, limit: 10 });
      expect(mockCommentRepo.list).toHaveBeenLastCalledWith(1, 10);
    });

    it("confirms comment deletion", async () => {
      mockCommentRepo.delete.mockResolvedValue();

      expect(await service.deleteIssueComment({ commentId: 4 })).toEqual({
        success: true,
        message: "Comment 4 deleted successfully",
      });
      expect(mockCommentRepo.delete).toHaveBeenCalledWith(4);
    });
  });

  describe("Draft Issues", () => {
    const created = { itemId: "PVTI_1", draftIssueId: "DI_1", title: "Draft Issue", body: "b" };
    const updated = { draftIssueId: "DI_1", title: "Draft Issue", body: "b" };

    it("creates and updates a draft issue through the repository", async () => {
      mockDraftRepo.create.mockResolvedValue(created);
      mockDraftRepo.update.mockResolvedValue(updated);

      const createData = { projectId: "project-1", title: "Draft Issue", body: "b" };
      expect(await service.createDraftIssue(createData)).toEqual(created);
      expect(mockDraftRepo.create).toHaveBeenCalledWith(createData);

      const updateData = { draftIssueId: "DI_1", title: "Draft Issue" };
      expect(await service.updateDraftIssue(updateData)).toEqual(updated);
      expect(mockDraftRepo.update).toHaveBeenCalledWith(updateData);
    });

    it("deletes a draft through its project item id", async () => {
      mockDraftRepo.delete.mockResolvedValue();

      const result = await service.deleteDraftIssue({ projectId: "project-1", itemId: "PVTI_1" });
      expect(result.success).toBe(true);
      expect(mockDraftRepo.delete).toHaveBeenCalledWith("project-1", "PVTI_1");
    });
  });
});
