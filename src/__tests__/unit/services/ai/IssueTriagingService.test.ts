import { generateText } from "ai";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { AIServiceFactory } from "../../../../services/ai/AIServiceFactory";
import type { IssueService } from "../../../../services/IssueService";
import { IssueTriagingService } from "../../../../services/IssueTriagingService";
import type { ProjectLinkingService } from "../../../../services/ProjectLinkingService";
import { ProjectManagementService } from "../../../../services/ProjectManagementService";
import { partialFake, structuredOutputResult } from "../../../helpers/aiFakes";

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
      listIssues: vi.fn().mockResolvedValue([]),
      updateIssue: vi.fn().mockResolvedValue({}),
      createIssueComment: vi
        .fn()
        .mockResolvedValue({ id: 1, body: "", user: "", createdAt: "", updatedAt: "" }),
    };
  }),
}));

describe("IssueTriagingService", () => {
  let service: IssueTriagingService;
  let mockAIService: { modelId: string; provider: string };
  let mockProjectService: {
    listProjectItems: Mock;
    updateProjectItem: Mock;
    listIssues: Mock;
    updateIssue: Mock;
    createIssueComment: Mock;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetAllMocks();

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
      listProjectItems: vi.fn().mockResolvedValue([
        { contentId: "issue-1", contentType: "issue" },
        { contentId: "issue-2", contentType: "issue" },
      ]),
      updateProjectItem: vi.fn(),
      listIssues: vi.fn().mockResolvedValue([]),
      updateIssue: vi.fn().mockResolvedValue({}),
      createIssueComment: vi
        .fn()
        .mockResolvedValue({ id: 1, body: "", user: "", createdAt: "", updatedAt: "" }),
    };

    (ProjectManagementService as Mock).mockImplementation(() => mockProjectService);

    // Use the mock project service directly since ProjectManagementService is mocked
    // This avoids TypeScript errors from the new 7-argument constructor signature
    service = new IssueTriagingService(
      AIServiceFactory.getInstance(),
      partialFake<ProjectManagementService>({
        linking: partialFake<ProjectLinkingService>({
          listProjectItems: mockProjectService.listProjectItems,
        }),
        issues: partialFake<IssueService>({
          listIssues: mockProjectService.listIssues,
          updateIssue: mockProjectService.updateIssue,
          createIssueComment: mockProjectService.createIssueComment,
        }),
      })
    );
  });

  describe("triageIssue", () => {
    it("should triage a critical bug correctly", async () => {
      const mockTriageResult = {
        classification: {
          category: "bug",
          priority: "critical",
          severity: "high",
          actionable: true,
        },
        actions: [
          {
            type: "add_label",
            description: "Add critical bug label",
            value: "critical-bug",
            applied: false,
          },
          {
            type: "set_priority",
            description: "Set priority to critical",
            value: "critical",
            applied: false,
          },
          {
            type: "assign_milestone",
            description: "Assign to current sprint",
            value: "Sprint 5",
            applied: false,
          },
        ],
        reasoning: "Critical security vulnerability affecting production users",
      };

      vi.mocked(generateText).mockResolvedValue(structuredOutputResult(mockTriageResult));

      const result = await service.triageIssue({
        projectId: "project-123",
        issueId: "issue-critical",
        issueNumber: 100,
        issueTitle: "SQL Injection vulnerability in search",
        issueDescription: "User input not sanitized in search endpoint",
      });

      expect(result.issueId).toBe("issue-critical");
      expect(result.classification.category).toBe("bug");
      expect(result.classification.priority).toBe("critical");
      expect(result.classification.severity).toBe("high");
      expect(result.actions).toHaveLength(3);
      expect(result.actions[0].type).toBe("add_label");
      expect(result.actions[0].applied).toBe(false);
      expect(result.reasoning).toBeDefined();
      expect(generateText).toHaveBeenCalledTimes(1);
    });

    it("should triage a feature request appropriately", async () => {
      const mockTriageResult = {
        classification: {
          category: "feature",
          priority: "medium",
          severity: "low",
          actionable: true,
        },
        actions: [
          {
            type: "add_label",
            description: "Add enhancement label",
            value: "enhancement",
            applied: false,
          },
          {
            type: "set_priority",
            description: "Set priority to medium",
            value: "medium",
            applied: false,
          },
        ],
        reasoning: "Valid feature request that aligns with product roadmap",
      };

      vi.mocked(generateText).mockResolvedValue(structuredOutputResult(mockTriageResult));

      const result = await service.triageIssue({
        projectId: "project-123",
        issueId: "issue-feature",
        issueNumber: 101,
        issueTitle: "Add dark mode support",
        issueDescription: "Users want a dark theme option",
      });

      expect(result.classification.category).toBe("feature");
      expect(result.classification.priority).toBe("medium");
      expect(result.actions[0].value).toBe("enhancement");
    });

    it("should identify non-actionable issues", async () => {
      const mockTriageResult = {
        classification: {
          category: "question",
          priority: "low",
          severity: "none",
          actionable: false,
        },
        actions: [
          {
            type: "add_label",
            description: "Add question label",
            value: "question",
            applied: false,
          },
          {
            type: "close",
            description: "Close as answered",
            value: "answered",
            applied: false,
          },
        ],
        reasoning: "User question that should be answered in discussions",
      };

      vi.mocked(generateText).mockResolvedValue(structuredOutputResult(mockTriageResult));

      const result = await service.triageIssue({
        projectId: "project-123",
        issueId: "issue-question",
        issueNumber: 102,
        issueTitle: "How do I install this?",
        issueDescription: "I am not sure how to install the application",
      });

      expect(result.classification.actionable).toBe(false);
      expect(result.actions).toContainEqual(expect.objectContaining({ type: "close" }));
    });

    it("should triage documentation issues with low priority", async () => {
      const mockTriageResult = {
        classification: {
          category: "documentation",
          priority: "low",
          severity: "low",
          actionable: true,
        },
        actions: [
          {
            type: "add_label",
            description: "Add documentation label",
            value: "documentation",
            applied: false,
          },
          {
            type: "add_label",
            description: "Add good-first-issue label",
            value: "good-first-issue",
            applied: false,
          },
        ],
        reasoning: "Simple documentation fix suitable for new contributors",
      };

      vi.mocked(generateText).mockResolvedValue(structuredOutputResult(mockTriageResult));

      const result = await service.triageIssue({
        projectId: "project-123",
        issueId: "issue-docs",
        issueNumber: 103,
        issueTitle: "Fix typo in API documentation",
        issueDescription: 'Change "recieve" to "receive" in API docs',
      });

      expect(result.classification.category).toBe("documentation");
      expect(result.classification.priority).toBe("low");
      expect(result.actions).toContainEqual(expect.objectContaining({ value: "good-first-issue" }));
    });
  });

  describe("triageAllIssues", () => {
    it("should triage multiple issues in bulk", async () => {
      const mockIssues = [
        {
          id: "issue-1",
          number: 1,
          title: "Critical bug",
          description: "System crash",
          labels: [],
          assignees: [],
          status: "open",
          createdAt: "2026-01-01",
          updatedAt: "2026-01-01",
          url: "",
        },
        {
          id: "issue-2",
          number: 2,
          title: "Feature request",
          description: "Add export functionality",
          labels: [],
          assignees: [],
          status: "open",
          createdAt: "2026-01-01",
          updatedAt: "2026-01-01",
          url: "",
        },
      ];

      mockProjectService.listIssues.mockResolvedValue(mockIssues);

      vi.mocked(generateText)
        .mockResolvedValueOnce(
          structuredOutputResult({
            classification: {
              category: "bug",
              priority: "critical",
              severity: "high",
              actionable: true,
            },
            actions: [{ type: "add_label", description: "Add critical label", value: "critical" }],
            reasoning: "Critical bug",
          })
        )
        .mockResolvedValueOnce(
          structuredOutputResult({
            classification: {
              category: "feature",
              priority: "medium",
              severity: "low",
              actionable: true,
            },
            actions: [{ type: "add_label", description: "Add enhancement", value: "enhancement" }],
            reasoning: "Valid feature",
          })
        );

      const result = await service.triageAllIssues({
        projectId: "project-123",
        onlyUntriaged: true,
      });

      expect(result.triaged).toBe(2);
      expect(result.results).toHaveLength(2);
    });

    it("should handle empty project gracefully", async () => {
      mockProjectService.listIssues.mockResolvedValue([]);

      const result = await service.triageAllIssues({
        projectId: "empty-project",
      });

      expect(result.triaged).toBe(0);
      expect(result.results).toHaveLength(0);
    });

    it("should skip already triaged issues when onlyUntriaged is true", async () => {
      const mockIssues = [
        {
          id: "issue-1",
          number: 1,
          title: "Bug",
          description: "Test",
          labels: ["bug", "triaged"],
          assignees: [],
          status: "open",
          createdAt: "2026-01-01",
          updatedAt: "2026-01-01",
          url: "",
        },
        {
          id: "issue-2",
          number: 2,
          title: "Feature",
          description: "Test",
          labels: [],
          assignees: [],
          status: "open",
          createdAt: "2026-01-01",
          updatedAt: "2026-01-01",
          url: "",
        },
      ];

      mockProjectService.listIssues.mockResolvedValue(mockIssues);

      vi.mocked(generateText).mockResolvedValue(
        structuredOutputResult({
          classification: {
            category: "feature",
            priority: "medium",
            severity: "low",
            actionable: true,
          },
          actions: [],
          reasoning: "Feature request",
        })
      );

      const result = await service.triageAllIssues({
        projectId: "project-123",
        onlyUntriaged: true,
      });

      // Only issue-2 should be triaged (issue-1 has 'triaged' label)
      expect(result.triaged).toBe(1);
      expect(result.results).toHaveLength(1);
    });
  });

  describe("triageAllIssues side effects and scope", () => {
    const issue = (id: string, number: number, labels: string[] = []) => ({
      id,
      number,
      title: `Issue ${number}`,
      description: "body",
      labels,
      assignees: [],
      status: "open",
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
      url: "",
    });
    const triageOutput = structuredOutputResult({
      classification: { category: "bug", priority: "high", actionable: true },
      actions: [{ type: "label", description: "Add label", value: "needs-repro" }],
      reasoning: "r",
    });

    it("writes nothing to GitHub unless autoApply is set", async () => {
      mockProjectService.listIssues.mockResolvedValue([issue("issue-1", 1)]);
      vi.mocked(generateText).mockResolvedValue(triageOutput);

      const result = await service.triageAllIssues({ projectId: "p" });

      expect(result.triaged).toBe(1);
      expect(mockProjectService.updateIssue).not.toHaveBeenCalled();
      expect(mockProjectService.createIssueComment).not.toHaveBeenCalled();
    });

    it("with autoApply keeps applied labels when adding the triaged marker", async () => {
      mockProjectService.listIssues.mockResolvedValue([issue("issue-1", 1, ["existing"])]);
      vi.mocked(generateText).mockResolvedValue(triageOutput);

      await service.triageAllIssues({ projectId: "p", autoApply: true });

      const lastLabelWrite = mockProjectService.updateIssue.mock.calls.at(-1);
      expect(lastLabelWrite?.[1].labels).toEqual(
        expect.arrayContaining(["existing", "needs-repro", "triaged"])
      );
      expect(mockProjectService.createIssueComment).toHaveBeenCalledTimes(1);
    });

    it("only triages issues that belong to the given project", async () => {
      mockProjectService.listIssues.mockResolvedValue([
        issue("issue-1", 1),
        issue("issue-elsewhere", 9),
      ]);
      vi.mocked(generateText).mockResolvedValue(triageOutput);

      const result = await service.triageAllIssues({ projectId: "p" });

      expect(result.results.map((r) => r.issueId)).toEqual(["issue-1"]);
    });
  });

  describe("error handling", () => {
    it("should throw error when AI service is unavailable", async () => {
      const mockFactory = AIServiceFactory.getInstance();
      (mockFactory.getModel as Mock).mockReturnValue(null);
      (mockFactory.getBestAvailableModel as Mock).mockReturnValue(null);

      await expect(
        service.triageIssue({
          projectId: "test",
          issueId: "test",
          issueNumber: 1,
          issueTitle: "Test",
        })
      ).rejects.toThrow("AI service is not available");
    });

    it("should handle malformed AI responses", async () => {
      vi.mocked(generateText).mockResolvedValue({
        output: { invalid: true },
      } as never);

      await expect(
        service.triageIssue({
          projectId: "test",
          issueId: "test",
          issueNumber: 1,
          issueTitle: "Test",
        })
      ).rejects.toThrow();
    });

    it("should handle AI generation errors", async () => {
      vi.mocked(generateText).mockRejectedValue(new Error("AI timeout"));

      await expect(
        service.triageIssue({
          projectId: "test",
          issueId: "test",
          issueNumber: 1,
          issueTitle: "Test",
        })
      ).rejects.toThrow("AI timeout");
    });

    it("should return empty results when no open issues exist", async () => {
      mockProjectService.listIssues.mockResolvedValue([]);

      const result = await service.triageAllIssues({
        projectId: "test",
      });

      expect(result.triaged).toBe(0);
      expect(result.results).toHaveLength(0);
      expect(mockProjectService.listIssues).toHaveBeenCalled();
    });
  });

  describe("action types", () => {
    it("should handle various action types correctly", async () => {
      const mockTriageResult = {
        classification: {
          category: "bug",
          priority: "critical",
          severity: "high",
          actionable: true,
        },
        actions: [
          {
            type: "add_label",
            description: "Add label",
            value: "critical",
            applied: false,
          },
          {
            type: "set_priority",
            description: "Set priority",
            value: "critical",
            applied: false,
          },
          {
            type: "assign_milestone",
            description: "Assign milestone",
            value: "Sprint 10",
            applied: false,
          },
          {
            type: "assign",
            description: "Assign to team lead",
            value: "@team-lead",
            applied: false,
          },
        ],
        reasoning: "Critical production bug",
      };

      vi.mocked(generateText).mockResolvedValue(structuredOutputResult(mockTriageResult));

      const result = await service.triageIssue({
        projectId: "project-123",
        issueId: "issue-prod",
        issueNumber: 250,
        issueTitle: "Production outage",
        issueDescription: "Service down for all users",
      });

      expect(result.actions).toHaveLength(4);
      expect(result.actions.map((a) => a.type)).toContain("add_label");
      expect(result.actions.map((a) => a.type)).toContain("set_priority");
      expect(result.actions.map((a) => a.type)).toContain("assign_milestone");
      expect(result.actions.map((a) => a.type)).toContain("assign");
    });
  });

  describe("severity assessment", () => {
    it("should assess high severity for critical bugs", async () => {
      const mockTriageResult = {
        classification: {
          category: "bug",
          priority: "critical",
          severity: "high",
          actionable: true,
        },
        actions: [],
        reasoning: "Data loss bug",
      };

      vi.mocked(generateText).mockResolvedValue(structuredOutputResult(mockTriageResult));

      const result = await service.triageIssue({
        projectId: "project-123",
        issueId: "issue-dataloss",
        issueNumber: 300,
        issueTitle: "User data getting deleted",
        issueDescription: "Data disappears after save",
      });

      expect(result.classification.severity).toBe("high");
      expect(result.classification.priority).toBe("critical");
    });

    it("should assess low severity for cosmetic issues", async () => {
      const mockTriageResult = {
        classification: {
          category: "bug",
          priority: "low",
          severity: "low",
          actionable: true,
        },
        actions: [],
        reasoning: "Minor UI alignment issue",
      };

      vi.mocked(generateText).mockResolvedValue(structuredOutputResult(mockTriageResult));

      const result = await service.triageIssue({
        projectId: "project-123",
        issueId: "issue-ui",
        issueNumber: 301,
        issueTitle: "Button slightly misaligned",
        issueDescription: "Button is 2px off center",
      });

      expect(result.classification.severity).toBe("low");
      expect(result.classification.priority).toBe("low");
    });
  });
});
