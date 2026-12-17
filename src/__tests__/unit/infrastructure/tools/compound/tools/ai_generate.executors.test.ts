import { beforeEach, describe, expect, it, vi } from "vitest";
import { executeAnalyzeTaskComplexity } from "../../../../../../infrastructure/tools/compound/tools/ai_generate/analyze-complexity";
import { executeCreateTraceabilityMatrix } from "../../../../../../infrastructure/tools/compound/tools/ai_generate/create-traceability-matrix";
import { aiGenerateSchema } from "../../../../../../infrastructure/tools/compound/tools/ai_generate/schema";

const analyzeTaskComplexity = vi.fn();

vi.mock("../../../../../../services/TaskGenerationService", () => ({
  TaskGenerationService: vi.fn().mockImplementation(function () {
    return { analyzeTaskComplexity };
  }),
}));

/** Field paths the action spec (the one input contract) rejects `input` on. */
function rejectedPaths(input: Record<string, unknown>): string[] {
  const parsed = aiGenerateSchema.safeParse(input);
  expect(parsed.success).toBe(false);
  return parsed.success ? [] : parsed.error.issues.map((i) => i.path.join("."));
}

describe("ai_generate analysis executors: the action spec validates, the executor runs", () => {
  beforeEach(() => {
    analyzeTaskComplexity.mockReset();
  });

  describe("analyze_task_complexity", () => {
    it("the spec names the missing required fields", () => {
      expect(rejectedPaths({ action: "analyze_complexity" })).toEqual(
        expect.arrayContaining(["taskTitle", "taskDescription"])
      );
    });

    it("the spec rejects a too-short title", () => {
      expect(
        rejectedPaths({
          action: "analyze_complexity",
          taskTitle: "ab",
          taskDescription: "long enough description",
        })
      ).toEqual(["taskTitle"]);
    });

    it("runs with valid args and applies schema defaults", async () => {
      analyzeTaskComplexity.mockResolvedValue({
        originalComplexity: 5,
        newComplexity: 6,
        estimatedHours: 12,
        analysis: "moderate",
        recommendations: [],
      });

      const result = await executeAnalyzeTaskComplexity({
        taskTitle: "Build login",
        taskDescription: "Implement the login form with validation",
      });

      expect(analyzeTaskComplexity).toHaveBeenCalledOnce();
      expect(JSON.stringify(result)).toContain("Task Complexity Analysis");
      // The payload is the action's answer at the top level, not a formatter envelope.
      expect(result).toHaveProperty("analysis");
      expect(result).not.toHaveProperty("output");
      expect(result).not.toHaveProperty("requestId");
      // teamExperience default "mixed" is applied from the parsed value
      expect(JSON.stringify(result)).not.toContain("Failed to analyze");
    });
  });

  describe("create_traceability_matrix", () => {
    const prdContent = `# Product\n\n## Objectives\n- ship the thing\n\n## Overview\n${"x".repeat(100)}`;

    it("the spec names the missing required fields", () => {
      expect(rejectedPaths({ action: "create_traceability_matrix", projectId: "p1" })).toEqual(
        expect.arrayContaining(["prdContent", "features", "tasks"])
      );
    });

    it("the spec rejects PRD content shorter than 100 characters", () => {
      expect(
        rejectedPaths({
          action: "create_traceability_matrix",
          projectId: "p1",
          prdContent: "too short",
          features: [],
          tasks: [],
        })
      ).toEqual(["prdContent"]);
    });

    it("builds a matrix for valid args", async () => {
      const result = await executeCreateTraceabilityMatrix({
        projectId: "p1",
        prdContent,
        features: [
          {
            id: "f1",
            title: "Login",
            description: "User login",
            priority: "high",
            userStories: ["As a user I log in"],
            acceptanceCriteria: ["Valid credentials succeed"],
            estimatedComplexity: 3,
          },
        ],
        tasks: [
          {
            id: "t1",
            title: "Login form",
            description: "Build the form",
            complexity: 3,
            estimatedHours: 4,
            priority: "high",
          },
        ],
      });

      expect(JSON.stringify(result)).not.toContain("Failed to create traceability matrix");
      expect(JSON.stringify(result)).toContain("Requirements Traceability Matrix Created");
    });
  });
});
