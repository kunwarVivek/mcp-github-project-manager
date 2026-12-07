import { generateText } from "ai";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { AIServiceFactory } from "../../../../services/ai/AIServiceFactory";
import { IssueEnrichmentService } from "../../../../services/IssueEnrichmentService";
import type { IssueService } from "../../../../services/IssueService";
import type { ProjectLinkingService } from "../../../../services/ProjectLinkingService";
import { ProjectManagementService } from "../../../../services/ProjectManagementService";
import { partialFake } from "../../../helpers/aiFakes";

// Mock the AI service factory
vi.mock("../../../../services/ai/AIServiceFactory", () => {
  const mockFactory = {
    getMainModel: vi.fn(),
    getFallbackModel: vi.fn(),
    getModel: vi.fn(),
    getBestAvailableModel: vi.fn(),
    getPRDModel: vi.fn(),
    getResearchModel: vi.fn(),
  };
  return {
    AIServiceFactory: {
      getInstance: vi.fn().mockReturnValue(mockFactory),
    },
  };
});

// Mock the ai package
vi.mock("ai", () => ({
  generateText: vi.fn(),
  Output: {
    object: ({ schema }: { schema: unknown }) => ({ schema }),
    array: ({ element }: { element: unknown }) => ({ element }),
  },
}));

// Mock ProjectManagementService
vi.mock("../../../../services/ProjectManagementService", () => ({
  ProjectManagementService: vi.fn().mockImplementation(function () {
    return {
      listProjectItems: vi.fn(),
      updateProjectItem: vi.fn(),
      createIssue: vi.fn(),
    };
  }),
}));

describe("IssueEnrichmentService", () => {
  let service: IssueEnrichmentService;
  let mockAIService: { modelId: string; provider: string };
  let mockProjectService: { listProjectItems: Mock; listMilestones: Mock; updateProjectItem: Mock };

  beforeEach(() => {
    vi.clearAllMocks();

    // Mock AI service - just needs to be a valid model object
    mockAIService = {
      modelId: "test-model",
      provider: "test-provider",
    };

    // Mock AIServiceFactory
    const mockFactory = {
      getMainModel: vi.fn().mockReturnValue(mockAIService),
      getFallbackModel: vi.fn().mockReturnValue(mockAIService),
      getModel: vi.fn().mockReturnValue(mockAIService),
      getBestAvailableModel: vi.fn().mockReturnValue(mockAIService),
      getPRDModel: vi.fn().mockReturnValue(mockAIService),
      getResearchModel: vi.fn().mockReturnValue(mockAIService),
    };

    (AIServiceFactory.getInstance as Mock).mockReturnValue(mockFactory);

    // Mock ProjectManagementService methods
    mockProjectService = {
      listProjectItems: vi.fn(),
      listMilestones: vi.fn(),
      updateProjectItem: vi.fn(),
    };

    (ProjectManagementService as Mock).mockImplementation(() => mockProjectService);

    // Use mockProjectService directly since ProjectManagementService is mocked
    // This avoids TypeScript errors from the new 7-argument constructor signature
    service = new IssueEnrichmentService(
      AIServiceFactory.getInstance(),
      partialFake<ProjectManagementService>({
        linking: partialFake<ProjectLinkingService>({
          listProjectItems: mockProjectService.listProjectItems,
        }),
      })
    );
  });

  describe("enrichIssue", () => {
    it("should enrich a single issue with comprehensive metadata", async () => {
      const mockEnrichment = {
        suggestedLabels: ["bug", "critical", "authentication"],
        suggestedPriority: "high",
        suggestedType: "bug",
        complexity: "moderate",
        estimatedEffort: "3-5 days",
        relatedIssues: ["#123", "#456"],
        milestone: "v1.0",
        sprint: "Sprint 3",
        reasoning: "This is a critical authentication bug affecting user login",
      };

      mockProjectService.listMilestones.mockResolvedValue([
        { id: "1", title: "v1.0", state: "open" },
      ]);

      (generateText as Mock).mockResolvedValue({
        output: mockEnrichment,
      });

      const result = await service.enrichIssue({
        projectId: "project-123",
        issueId: "issue-456",
        issueTitle: "Users cannot login",
        issueDescription: "The login form is not working after recent changes",
        projectContext: "This is a production web application",
      });

      expect(result.issueId).toBe("issue-456");
      expect(result.suggestedLabels).toContain("bug");
      expect(result.suggestedLabels).toContain("critical");
      expect(result.suggestedPriority).toBe("high");
      expect(result.suggestedType).toBe("bug");
      expect(result.complexity).toBe("moderate");
      expect(result.estimatedEffort).toBe("3-5 days");
      expect(result.relatedIssues).toHaveLength(2);
      expect(result.reasoning).toBeDefined();
      expect(generateText).toHaveBeenCalledTimes(1);
    });

    it("should handle feature requests differently than bugs", async () => {
      const mockFeatureEnrichment = {
        suggestedLabels: ["enhancement", "feature", "ui"],
        suggestedPriority: "medium",
        suggestedType: "feature",
        complexity: "complex",
        estimatedEffort: "1-2 weeks",
        relatedIssues: [],
        reasoning: "This is a new feature request requiring UI/UX work",
      };

      mockProjectService.listMilestones.mockResolvedValue([]);

      (generateText as Mock).mockResolvedValue({
        output: mockFeatureEnrichment,
      });

      const result = await service.enrichIssue({
        projectId: "project-123",
        issueId: "issue-789",
        issueTitle: "Add dark mode support",
        issueDescription: "Users want a dark theme option for the application",
      });

      expect(result.suggestedType).toBe("feature");
      expect(result.suggestedLabels).toContain("enhancement");
      expect(result.complexity).toBe("complex");
    });

    it("should suggest low priority for documentation tasks", async () => {
      const mockDocsEnrichment = {
        suggestedLabels: ["documentation", "good-first-issue"],
        suggestedPriority: "low",
        suggestedType: "documentation",
        complexity: "simple",
        estimatedEffort: "2-4 hours",
        relatedIssues: [],
        reasoning: "Documentation update is straightforward",
      };

      mockProjectService.listMilestones.mockResolvedValue([]);

      (generateText as Mock).mockResolvedValue({
        output: mockDocsEnrichment,
      });

      const result = await service.enrichIssue({
        projectId: "project-123",
        issueId: "issue-doc",
        issueTitle: "Update README with installation instructions",
        issueDescription: "Add step-by-step installation guide to README",
      });

      expect(result.suggestedPriority).toBe("low");
      expect(result.suggestedType).toBe("documentation");
      expect(result.complexity).toBe("simple");
      expect(result.suggestedLabels).toContain("good-first-issue");
    });

    it("should identify critical issues correctly", async () => {
      const mockCriticalEnrichment = {
        suggestedLabels: ["bug", "critical", "security", "urgent"],
        suggestedPriority: "critical",
        suggestedType: "bug",
        complexity: "complex",
        estimatedEffort: "1-2 days",
        relatedIssues: [],
        reasoning: "Security vulnerability needs immediate attention",
      };

      mockProjectService.listMilestones.mockResolvedValue([]);

      (generateText as Mock).mockResolvedValue({
        output: mockCriticalEnrichment,
      });

      const result = await service.enrichIssue({
        projectId: "project-123",
        issueId: "issue-sec",
        issueTitle: "SQL injection vulnerability in search",
        issueDescription: "User input is not properly sanitized",
      });

      expect(result.suggestedPriority).toBe("critical");
      expect(result.suggestedLabels).toContain("security");
      expect(result.suggestedLabels).toContain("urgent");
    });
  });

  describe("enrichIssues", () => {
    it("should enrich multiple issues in bulk", async () => {
      const mockIssues = {
        items: [
          {
            id: "issue-1",
            number: 1,
            title: "Bug in login",
            body: "Users cannot login",
          },
          {
            id: "issue-2",
            number: 2,
            title: "Add new feature",
            body: "Need dark mode",
          },
        ],
      };

      mockProjectService.listProjectItems.mockResolvedValue(mockIssues.items);
      mockProjectService.listMilestones.mockResolvedValue([]);

      (generateText as Mock)
        .mockResolvedValueOnce({
          output: {
            suggestedLabels: ["bug"],
            suggestedPriority: "high",
            suggestedType: "bug",
            complexity: "moderate",
            estimatedEffort: "2 days",
            relatedIssues: [],
            reasoning: "Critical bug",
          },
        })
        .mockResolvedValueOnce({
          output: {
            suggestedLabels: ["feature"],
            suggestedPriority: "medium",
            suggestedType: "feature",
            complexity: "complex",
            estimatedEffort: "1 week",
            relatedIssues: [],
            reasoning: "New feature",
          },
        });

      const result = await service.enrichIssues({
        projectId: "project-123",
        issueIds: ["issue-1", "issue-2"],
        projectContext: "Web application",
      });

      expect(result).toHaveLength(2);
      expect(result[0].suggestedType).toBe("bug");
      expect(result[1].suggestedType).toBe("feature");
      expect(generateText).toHaveBeenCalledTimes(2);
    });

    it("should filter issues by provided issueIds", async () => {
      const mockIssues = {
        items: [
          { id: "issue-1", number: 1, title: "Bug 1", body: "Bug 1" },
          { id: "issue-2", number: 2, title: "Bug 2", body: "Bug 2" },
          { id: "issue-3", number: 3, title: "Bug 3", body: "Bug 3" },
        ],
      };

      mockProjectService.listProjectItems.mockResolvedValue(mockIssues.items);
      mockProjectService.listMilestones.mockResolvedValue([]);

      (generateText as Mock).mockResolvedValue({
        output: {
          suggestedLabels: ["bug"],
          suggestedPriority: "high",
          suggestedType: "bug",
          complexity: "simple",
          estimatedEffort: "1 day",
          relatedIssues: [],
          reasoning: "Bug fix needed",
        },
      });

      const result = await service.enrichIssues({
        projectId: "project-123",
        issueIds: ["issue-1", "issue-3"],
      });

      expect(result).toHaveLength(2);
      expect(result[0].issueId).toBe("issue-1");
      expect(result[1].issueId).toBe("issue-3");
    });

    it("should handle empty project gracefully", async () => {
      mockProjectService.listProjectItems.mockResolvedValue({ items: [] });

      const result = await service.enrichIssues({
        projectId: "empty-project",
        issueIds: [],
      });

      expect(result).toHaveLength(0);
    });
  });

  describe("applyEnrichment", () => {
    const enrichment: import("../../../../services/IssueEnrichmentService").IssueEnrichmentResult =
      {
        issueId: "issue-123",
        suggestedLabels: ["bug", "critical"],
        suggestedPriority: "high" as const,
        suggestedType: "bug" as const,
        complexity: "moderate" as const,
        estimatedEffort: "3 days",
        relatedIssues: [],
        reasoning: "Critical bug requiring immediate attention",
      };

    const serviceWithIssue = (labels: string[]) => {
      const getIssue = vi.fn().mockResolvedValue({ id: "issue-123", labels });
      const updateIssue = vi.fn().mockResolvedValue({});
      const svc = new IssueEnrichmentService(
        AIServiceFactory.getInstance(),
        partialFake<ProjectManagementService>({
          issues: partialFake<IssueService>({ getIssue, updateIssue }),
        })
      );
      return { svc, updateIssue };
    };

    it("writes suggested labels and a priority label to the issue and reports them", async () => {
      const { svc, updateIssue } = serviceWithIssue(["existing"]);

      const result = await svc.applyEnrichment({
        projectId: "project-123",
        issueNumber: 42,
        enrichment,
        applyLabels: true,
      });

      expect(updateIssue).toHaveBeenCalledWith("issue-123", {
        labels: ["existing", "bug", "critical", "priority:high"],
      });
      expect(result.applied).toEqual(["labels"]);
      expect(result.addedLabels).toEqual(["bug", "critical", "priority:high"]);
    });

    it("replaces a stale priority label instead of stacking two", async () => {
      const { svc, updateIssue } = serviceWithIssue(["priority:low", "bug", "critical"]);

      await svc.applyEnrichment({ projectId: "p", issueNumber: 42, enrichment, applyLabels: true });

      expect(updateIssue.mock.calls[0][1].labels).toEqual(["bug", "critical", "priority:high"]);
    });

    it("reports nothing applied and writes nothing when the issue already matches", async () => {
      const { svc, updateIssue } = serviceWithIssue(["bug", "critical", "priority:high"]);

      const result = await svc.applyEnrichment({
        projectId: "p",
        issueNumber: 42,
        enrichment,
        applyLabels: true,
      });

      expect(result).toEqual({ applied: [], addedLabels: [] });
      expect(updateIssue).not.toHaveBeenCalled();
    });

    it("does not touch the issue when labels are not to be applied", async () => {
      const { svc, updateIssue } = serviceWithIssue([]);

      const result = await svc.applyEnrichment({
        projectId: "p",
        issueNumber: 42,
        enrichment,
        applyLabels: false,
      });

      expect(result.applied).toEqual([]);
      expect(updateIssue).not.toHaveBeenCalled();
    });
  });

  describe("error handling", () => {
    it("should throw error when AI service is unavailable", async () => {
      const mockFactory = AIServiceFactory.getInstance();
      (mockFactory.getModel as Mock).mockReturnValue(null);
      (mockFactory.getBestAvailableModel as Mock).mockReturnValue(null);

      mockProjectService.listMilestones.mockResolvedValue([]);

      await expect(
        service.enrichIssue({
          projectId: "test",
          issueId: "test",
          issueTitle: "Test",
        })
      ).rejects.toThrow("AI service is not available");
    });

    it("should handle malformed AI responses", async () => {
      mockProjectService.listMilestones.mockResolvedValue([]);

      (generateText as Mock).mockRejectedValue(new Error("Schema validation failed"));

      await expect(
        service.enrichIssue({
          projectId: "test",
          issueId: "test",
          issueTitle: "Test",
        })
      ).rejects.toThrow("Schema validation failed");
    });

    it("should handle AI generation errors", async () => {
      mockProjectService.listMilestones.mockResolvedValue([]);

      (generateText as Mock).mockRejectedValue(new Error("AI model error"));

      await expect(
        service.enrichIssue({
          projectId: "test",
          issueId: "test",
          issueTitle: "Test",
        })
      ).rejects.toThrow("AI model error");
    });
  });

  describe("related issues detection", () => {
    it("should identify related issues based on content", async () => {
      const mockEnrichment = {
        suggestedLabels: ["bug", "authentication"],
        suggestedPriority: "high",
        suggestedType: "bug",
        complexity: "moderate",
        estimatedEffort: "2 days",
        relatedIssues: ["#42", "#55", "#67"],
        reasoning: "Related to other auth issues #42 and #55",
      };

      mockProjectService.listMilestones.mockResolvedValue([]);

      (generateText as Mock).mockResolvedValue({
        output: mockEnrichment,
      });

      const result = await service.enrichIssue({
        projectId: "project-123",
        issueId: "issue-auth",
        issueTitle: "OAuth login broken",
        issueDescription: "OAuth authentication fails for Google provider",
      });

      expect(result.relatedIssues).toHaveLength(3);
      expect(result.relatedIssues).toContain("#42");
      expect(result.relatedIssues).toContain("#55");
    });
  });

  describe("complexity assessment", () => {
    it("should assess simple tasks correctly", async () => {
      const mockEnrichment = {
        suggestedLabels: ["documentation"],
        suggestedPriority: "low",
        suggestedType: "documentation",
        complexity: "simple",
        estimatedEffort: "1 hour",
        relatedIssues: [],
        reasoning: "Simple typo fix",
      };

      mockProjectService.listMilestones.mockResolvedValue([]);

      (generateText as Mock).mockResolvedValue({
        output: mockEnrichment,
      });

      const result = await service.enrichIssue({
        projectId: "project-123",
        issueId: "issue-typo",
        issueTitle: "Fix typo in README",
        issueDescription: 'Change "recieve" to "receive"',
      });

      expect(result.complexity).toBe("simple");
      expect(result.estimatedEffort).toBe("1 hour");
    });

    it("should assess complex tasks correctly", async () => {
      const mockEnrichment = {
        suggestedLabels: ["feature", "complex", "architecture"],
        suggestedPriority: "high",
        suggestedType: "enhancement",
        complexity: "complex",
        estimatedEffort: "2-3 weeks",
        relatedIssues: [],
        reasoning: "Major architectural change requiring refactoring",
      };

      mockProjectService.listMilestones.mockResolvedValue([]);

      (generateText as Mock).mockResolvedValue({
        output: mockEnrichment,
      });

      const result = await service.enrichIssue({
        projectId: "project-123",
        issueId: "issue-refactor",
        issueTitle: "Refactor to microservices architecture",
        issueDescription: "Migrate monolith to microservices",
      });

      expect(result.complexity).toBe("complex");
      expect(result.estimatedEffort).toContain("weeks");
    });
  });
});
