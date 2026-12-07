import { vi } from "vitest";
import { MCPToolTestUtils } from "../utils/MCPToolTestUtils";

/**
 * Comprehensive E2E tests for AI Task Management Tools
 *
 * All tests use the compound tool `ai_generate` with action-based routing.
 * Granular v1 tool names (generate_prd, parse_prd, etc.) are NOT listed
 * by the server — only `ai_generate` (and `ai_analyze`, `ai_plan`) appear.
 *
 * Tool mapping (v1 granular → v2 compound + action):
 *   generate_prd             → ai_generate  action:'draft_prd'
 *   enhance_prd              → ai_generate  action:'revise_prd'   (PRD referenced by issue number)
 *   parse_prd                → ai_generate  action:'generate_tasks' (PRD referenced by issue number)
 *   add_feature              → ai_generate  action:'add_feature'
 *   get_next_task            → ai_generate  action:'get_next_task'
 *   analyze_task_complexity   → ai_generate  action:'analyze_complexity'
 *   expand_task              → ai_generate  action:'expand_task'
 *   create_traceability_matrix → ai_generate action:'create_traceability_matrix'
 */

/**
 * The live API is slow: a single tool call can take 10-25 seconds. The
 * global test timeout is 10s, which is right for the unit suites and too
 * short here - the failures were timeouts, not broken behaviour.
 */
vi.setConfig({ testTimeout: 30000 });

const AI_COMPOUND_TOOL = "ai_generate";

/** Actions with required parameters: an empty call must be rejected. */
const AI_GENERATE_ACTIONS = [
  "draft_prd",
  "get_prd",
  "revise_prd",
  "generate_tasks",
  "add_feature",
  "analyze_complexity",
  "expand_task",
  "create_traceability_matrix",
];

interface ParsedTask {
  title?: string;
  description?: string;
}

/** The `data` of an ActionOutcome carried in a tool result's text content. */
function outcomeData(content: string): Record<string, unknown> {
  const outcome: { data?: Record<string, unknown> } = JSON.parse(content);
  return outcome.data ?? {};
}

MCPToolTestUtils.createTestSuite(
  "AI Task Management Tools E2E",
  "both"
)((utils: MCPToolTestUtils | undefined) => {
  let generatedPRDContent: string;
  let prdNumber: string;
  let parsedTasks: ParsedTask[];
  let projectId: string;

  describe("AI Tool Registration", () => {
    it("should list the ai_generate compound tool over MCP", async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }
      const tools = await utils.listTools();

      const tool = tools.find((t) => t.name === AI_COMPOUND_TOOL);
      expect(tool).toBeDefined();
      expect(tool?.name).toBe(AI_COMPOUND_TOOL);
      expect(tool?.description).toBeDefined();
      expect(tool?.inputSchema).toBeDefined();
    });

    it("should NOT list granular AI tool names", async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }
      const tools = await utils.listTools();
      const names = tools.map((t) => t.name);

      for (const granular of [
        "generate_prd",
        "parse_prd",
        "get_next_task",
        "analyze_task_complexity",
        "expand_task",
        "enhance_prd",
        "create_traceability_matrix",
        "add_feature",
      ]) {
        expect(names).not.toContain(granular);
      }
    });

    it("should validate ai_generate tool has proper schema", async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }
      expect(await utils.validateToolExists(AI_COMPOUND_TOOL)).toBe(true);
    });
  });

  describe("PRD Generation Tools", () => {
    it("should draft a PRD from a project idea and store it as an issue", async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }
      const response = await utils.callTool(AI_COMPOUND_TOOL, {
        action: "draft_prd",
        projectIdea:
          "A modern task management application with AI-powered task prioritization and team collaboration features",
        projectName: "TaskFlow AI",
        targetUsers: ["project-managers", "developers", "team-leads"],
        timeline: "6 months",
        complexity: "medium" as const,
        author: "e2e-test-team",
        stakeholders: ["engineering", "design", "product"],
        apply: true,
      });

      expect(response).toBeDefined();
      const content = MCPToolTestUtils.extractContent(response);
      expect(content).toContain("TaskFlow AI");
      expect(content).toContain("Objectives");
      expect(content).toContain("Features");

      const data = outcomeData(content);
      expect(data.issueNumber).toMatch(/^[1-9]\d*$/);
      prdNumber = String(data.issueNumber);
      generatedPRDContent = String(data.markdown);
    });

    it("should validate draft_prd arguments", async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }
      // Missing required 'action' or bad projectIdea should trigger validation
      const validation = await utils.testToolValidation(AI_COMPOUND_TOOL, {
        action: "draft_prd",
        projectIdea: "",
        complexity: "invalid",
      });

      expect(validation.hasValidation).toBe(true);
    });

    it("should revise a stored PRD", async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }
      if (!prdNumber) {
        console.log("Skipping: No PRD stored to revise");
        return;
      }

      const response = await utils.callTool(AI_COMPOUND_TOOL, {
        action: "revise_prd",
        prd: prdNumber,
        enhancementType: "technical" as const,
        focusAreas: ["architecture", "security", "performance"],
      });

      expect(response).toBeDefined();
      const data = outcomeData(MCPToolTestUtils.extractContent(response));
      expect(String(data.markdown).length).toBeGreaterThan(0);
      expect(data.mode).toBe("preview");
    });
  });

  describe("Task Generation and Parsing Tools", () => {
    it("should generate tasks from the stored PRD", async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }
      if (!prdNumber) {
        console.log("Skipping: No PRD stored to generate tasks from");
        return;
      }

      const response = await utils.callTool(AI_COMPOUND_TOOL, {
        action: "generate_tasks",
        prd: prdNumber,
        maxTasks: 10,
        includeSubtasks: true,
      });

      expect(response).toBeDefined();
      const content = MCPToolTestUtils.extractContent(response);

      // Parse the response to get tasks
      let responseData: { tasks?: ParsedTask[] };
      try {
        responseData = JSON.parse(content);
      } catch {
        // If content is not JSON, it might be a summary
        expect(content).toContain("tasks");
        return;
      }

      expect(responseData.tasks).toBeDefined();
      expect(Array.isArray(responseData.tasks)).toBe(true);
      expect(responseData.tasks?.length ?? 0).toBeGreaterThan(0);

      parsedTasks = responseData.tasks ?? [];
      projectId = `test-project-${Date.now()}`;
    });

    it("should get next task recommendations", async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }
      if (!parsedTasks || parsedTasks.length === 0) {
        console.log("Skipping: No tasks available for recommendations");
        return;
      }

      const response = await utils.callTool(AI_COMPOUND_TOOL, {
        action: "get_next_task",
        projectId: projectId || "test-project",
        limit: 5,
      });

      expect(response).toBeDefined();
      const content = MCPToolTestUtils.extractContent(response);

      // A ListResult of ranked tasks
      expect(content).toContain("items");
    });

    it("should analyze task complexity", async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }
      if (!parsedTasks || parsedTasks.length === 0) {
        console.log("Skipping: No tasks available for complexity analysis");
        return;
      }

      const firstTask = parsedTasks[0];

      const response = await utils.callTool(AI_COMPOUND_TOOL, {
        action: "analyze_complexity",
        taskTitle: firstTask.title || "Sample Task",
        taskDescription: firstTask.description || "Sample task description",
        projectContext: "Web application development",
        teamExperience: "mid" as const,
        includeRecommendations: true,
      });

      expect(response).toBeDefined();
      const content = MCPToolTestUtils.extractContent(response);

      expect(content).toContain("complexity");
      expect(content).toContain("score");
    });

    it("should expand a task into subtasks", async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }
      if (!parsedTasks || parsedTasks.length === 0) {
        console.log("Skipping: No tasks available for expansion");
        return;
      }

      const firstTask = parsedTasks[0];

      const response = await utils.callTool(AI_COMPOUND_TOOL, {
        action: "expand_task",
        taskTitle: firstTask.title || "Sample Task",
        taskDescription: firstTask.description || "Sample task description",
        currentComplexity: 6,
        maxSubtasks: 5,
        includeEstimates: true,
        includeDependencies: true,
      });

      expect(response).toBeDefined();
      const content = MCPToolTestUtils.extractContent(response);

      expect(content).toContain("subtasks");
    });
  });

  describe("Feature Management Tools", () => {
    it("should add a feature to existing project", async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }

      const response = await utils.callTool(AI_COMPOUND_TOOL, {
        action: "add_feature",
        featureIdea: "Real-time Notifications",
        description: "Add real-time push notifications for task updates and team collaboration",
        targetProject: projectId || "test-project",
        requestedBy: "e2e-test",
        autoApprove: false,
        expandToTasks: true,
      });

      expect(response).toBeDefined();
      const content = MCPToolTestUtils.extractContent(response);

      expect(content).toContain("Real-time Notifications");
      expect(content).toContain("feature");
    });

    it("should validate add_feature arguments", async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }

      const validation = await utils.testToolValidation(AI_COMPOUND_TOOL, {
        action: "add_feature",
        featureIdea: "",
        description: "",
      });

      expect(validation.hasValidation).toBe(true);
    });
  });

  describe("Traceability and Requirements Tools", () => {
    it("should create traceability matrix", async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }
      if (!generatedPRDContent) {
        console.log("Skipping: No PRD available for traceability matrix");
        return;
      }

      const response = await utils.callTool(AI_COMPOUND_TOOL, {
        action: "create_traceability_matrix",
        prdContent: generatedPRDContent,
        projectId: projectId || "test-project",
        features: [
          {
            id: "f1",
            title: "Notifications",
            description: "Real-time notifications",
            priority: "high",
            userStories: ["As a user I get notified"],
            acceptanceCriteria: ["A notification arrives within 5 seconds"],
            estimatedComplexity: 5,
          },
        ],
        tasks: [
          {
            id: "t1",
            title: "Build notification service",
            description: "Push notifications",
            complexity: 5,
            estimatedHours: 16,
            priority: "high",
          },
        ],
        includeUseCases: true,
        includeTraceabilityLinks: true,
        includeCoverageAnalysis: true,
        validateCompleteness: true,
      });

      expect(response).toBeDefined();
      const content = MCPToolTestUtils.extractContent(response);

      expect(content).toContain("traceability");
      expect(content).toContain("requirements");
    });
  });

  describe("AI Tool Error Handling", () => {
    it("should handle missing AI credentials gracefully", async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }
      // Test with environment that might not have AI credentials
      const originalKey = process.env.ANTHROPIC_API_KEY;
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.OPENAI_API_KEY;
      delete process.env.GOOGLE_API_KEY;

      try {
        const response = await utils.callTool(AI_COMPOUND_TOOL, {
          action: "draft_prd",
          projectIdea: "Simple test project for the missing credentials case",
          projectName: "Test",
          targetUsers: ["users"],
          timeline: "1 month",
          complexity: "low",
          author: "test",
        });

        // Should either work with fallback or provide meaningful error
        expect(response).toBeDefined();
      } catch (error) {
        // Should provide meaningful error message about missing credentials
        expect(error instanceof Error ? error.message : String(error)).toMatch(
          /AI|credential|key|service/i
        );
      } finally {
        // Restore original key
        if (originalKey) {
          process.env.ANTHROPIC_API_KEY = originalKey;
        }
      }
    });

    it("should validate all ai_generate actions reject empty args", async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }

      for (const action of AI_GENERATE_ACTIONS) {
        // Send just the action with no other args — should trigger validation
        const validation = await utils.testToolValidation(AI_COMPOUND_TOOL, { action });
        expect(validation.hasValidation).toBe(true);
      }
    });
  });

  describe("AI Tool Integration", () => {
    it("should handle complete AI workflow", async () => {
      if (!utils) {
        console.log("Skipping: utils not initialized (missing credentials)");
        return;
      }
      // Test complete workflow: Generate PRD -> Parse to tasks -> Get recommendations
      const projectIdea = "A simple note-taking application with markdown support";

      // Step 1: Generate PRD
      const prdResponse = await utils.callTool(AI_COMPOUND_TOOL, {
        action: "draft_prd",
        projectIdea,
        projectName: "NoteMD",
        targetUsers: ["students", "writers"],
        timeline: "3 months",
        complexity: "low",
        author: "e2e-test",
        apply: true,
      });

      const prdContent = MCPToolTestUtils.extractContent(prdResponse);
      expect(prdContent).toContain("NoteMD");

      // Step 2: Plan tasks from the stored PRD
      const parseResponse = await utils.callTool(AI_COMPOUND_TOOL, {
        action: "generate_tasks",
        prd: String(outcomeData(prdContent).issueNumber),
        maxTasks: 5,
        includeSubtasks: false,
      });

      expect(parseResponse).toBeDefined();

      // Step 3: Get task recommendations
      const recommendationsResponse = await utils.callTool(AI_COMPOUND_TOOL, {
        action: "get_next_task",
        projectId: "notemd-test",
        limit: 3,
      });

      expect(recommendationsResponse).toBeDefined();
    });
  });
});
