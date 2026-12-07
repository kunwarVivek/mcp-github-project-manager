import { z } from "zod";
import type {
  FeatureAdditionRequest,
  FeatureExpansionResult,
  PRDDocument,
  ProjectFeatureRoadmap,
  TaskLifecycleState,
} from "../../../domain/ai-types.js";
import type { MCPResponse } from "../../../domain/mcp-types.js";
import { FeatureManagementService } from "../../../services/FeatureManagementService.js";
import { logger, redactSecretPatterns } from "../../logger/index.js";
import { ANNOTATION_PATTERNS } from "../annotations/tool-annotations.js";
import { AddFeatureOutputSchema } from "../schemas/ai-schemas.js";
import { ToolResultFormatter } from "../ToolResultFormatter.js";
import { type ToolDefinition, type ToolSchema, ToolValidator } from "../ToolValidator.js";

// Schema for add_feature tool
const addFeatureSchema = z.object({
  featureIdea: z.string().min(10).describe("The feature idea or title"),
  description: z.string().min(20).describe("Detailed description of the feature"),
  targetProject: z.string().optional().describe("GitHub project ID to add tasks to"),
  businessJustification: z.string().optional().describe("Business justification for the feature"),
  targetUsers: z.array(z.string()).optional().describe("Target user groups for this feature"),
  requestedBy: z.string().describe("Person requesting the feature"),
  autoApprove: z
    .boolean()
    .default(false)
    .describe("Whether to auto-approve the feature without manual review"),
  expandToTasks: z
    .boolean()
    .default(true)
    .describe("Whether to immediately expand the feature into tasks"),
  createLifecycle: z
    .boolean()
    .default(true)
    .describe("Whether to create complete task lifecycle management"),
});

export type AddFeatureArgs = z.infer<typeof addFeatureSchema>;

/**
 * Implementation function for add_feature tool
 */
async function executeAddFeature(rawArgs: unknown): Promise<MCPResponse> {
  const args = ToolValidator.validate(
    "add_feature",
    rawArgs,
    addFeatureSchema as unknown as ToolSchema<AddFeatureArgs>
  );
  const featureService = new FeatureManagementService();

  try {
    // PRDs are not persisted anywhere (no PRD store exists), so there is no PRD to
    // look up or update: the feature is analysed, expanded and tracked on its own.

    // Create complete feature lifecycle
    const result = await featureService.createCompleteFeatureLifecycle({
      featureIdea: args.featureIdea,
      description: args.description,
      targetProject: args.targetProject,
      requestedBy: args.requestedBy,
      businessJustification: args.businessJustification,
      autoApprove: args.autoApprove,
    });

    // Format response
    const summary = formatFeatureAdditionSummary(result);

    return ToolResultFormatter.formatSuccess("add_feature", {
      summary,
      featureRequest: result.featureRequest,
      // The expansion is an in-memory plan: nothing is written to GitHub here.
      // Use ai_generate materialize_tasks to turn the planned tasks into issues.
      tasksPlanned: result.expansionResult?.tasks.length || 0,
      issuesCreated: 0,
      estimatedEffort: result.expansionResult?.estimatedEffort || 0,
    });
  } catch (error) {
    logger.error(`Error in add_feature tool: ${error}`);
    // A failed call is an error result, never a success carrying an error:
    // the dispatcher maps a throw to `isError: true`.
    const message = redactSecretPatterns(error instanceof Error ? error.message : "Unknown error");
    if (isAIUnavailable(message)) {
      throw new Error(
        `add_feature needs an AI provider and none is available (${message}). ` +
          "Set one of ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_API_KEY, PERPLEXITY_API_KEY or " +
          "GOOGLE_VERTEX_PROJECT and restart the server."
      );
    }
    throw new Error(`Failed to add feature: ${message}`);
  }
}

function isAIUnavailable(message: string): boolean {
  return (
    message.includes("AI service is not available") ||
    message.includes("API key") ||
    message.includes("provider")
  );
}

/** Subset of the feature lifecycle result consumed by the summary formatter. */
interface FeatureAdditionSummaryInput {
  featureRequest: FeatureAdditionRequest;
  analysis?: {
    recommendation: string;
    priority: string;
    complexity: number;
    estimatedEffort: number;
    risks: string[];
  };
  updatedPRD?: PRDDocument;
  expansionResult?: FeatureExpansionResult;
  lifecycleStates?: TaskLifecycleState[];
  roadmapUpdate?: ProjectFeatureRoadmap;
}

/**
 * Helper function to format feature addition summary
 */
function formatFeatureAdditionSummary(result: FeatureAdditionSummaryInput): string {
  const sections = [
    "# Feature Addition Complete",
    "",
    `## Feature: ${result.featureRequest.featureIdea}`,
    `**Status:** ${result.featureRequest.status}`,
    `**Requested by:** ${result.featureRequest.requestedBy}`,
    `**Created:** ${new Date(result.featureRequest.createdAt).toLocaleString()}`,
    "",
  ];

  // Analysis summary
  if (result.analysis) {
    sections.push(
      "## Analysis Summary",
      `**Recommendation:** ${result.analysis.recommendation}`,
      `**Priority:** ${result.analysis.priority}`,
      `**Complexity:** ${result.analysis.complexity}/10`,
      `**Estimated Effort:** ${result.analysis.estimatedEffort} hours`,
      ""
    );

    if (result.analysis.risks.length > 0) {
      sections.push(
        "**Key Risks:**",
        ...result.analysis.risks.map((risk: string) => `- ${risk}`),
        ""
      );
    }
  }

  // PRD update
  if (result.updatedPRD) {
    sections.push(
      "## PRD Updated",
      `**PRD:** ${result.updatedPRD.title}`,
      `**Version:** ${result.updatedPRD.version}`,
      `**Total Features:** ${result.updatedPRD.features.length}`,
      ""
    );
  }

  // Task breakdown
  if (result.expansionResult) {
    sections.push(
      "## Task Breakdown",
      `**Total Tasks:** ${result.expansionResult.tasks.length}`,
      `**Estimated Effort:** ${result.expansionResult.estimatedEffort} hours`,
      `**Risk Level:** ${result.expansionResult.riskAssessment.level}`,
      `**Suggested Milestone:** ${result.expansionResult.suggestedMilestone}`,
      ""
    );

    // Task summary by priority
    const tasksByPriority = result.expansionResult.tasks.reduce<Record<string, number>>(
      (acc, task) => {
        acc[task.priority] = (acc[task.priority] || 0) + 1;
        return acc;
      },
      {}
    );

    sections.push(
      "**Tasks by Priority:**",
      ...Object.entries(tasksByPriority).map(
        ([priority, count]) => `- ${priority}: ${count} tasks`
      ),
      ""
    );

    // High-priority tasks
    const highPriorityTasks = result.expansionResult.tasks
      .filter((task) => task.priority === "critical" || task.priority === "high")
      .slice(0, 5);

    if (highPriorityTasks.length > 0) {
      sections.push(
        "**High-Priority Tasks:**",
        ...highPriorityTasks.map(
          (task) => `- ${task.title} (${task.complexity}/10, ${task.estimatedHours}h)`
        ),
        ""
      );
    }
  }

  // Lifecycle management
  if (result.lifecycleStates) {
    sections.push(
      "## Lifecycle Management",
      `**Tasks with Lifecycle Tracking:** ${result.lifecycleStates.length}`,
      `**Current Phase:** Planning (all tasks start in planning phase)`,
      ""
    );
  }

  // Roadmap update
  if (result.roadmapUpdate) {
    sections.push(
      "## Roadmap Impact",
      `**Project:** ${result.roadmapUpdate.projectId}`,
      `**Planned Features:** ${result.roadmapUpdate.features.planned.length}`,
      ""
    );
  }

  // Next steps
  sections.push(
    "## Next Steps",
    "1. Review the generated tasks and adjust priorities if needed",
    "2. Assign tasks to team members",
    "3. Start with planning phase for high-priority tasks",
    "4. Use `get_next_task` to get recommendations for what to work on first",
    "5. Use `update_task_lifecycle` to track progress through phases",
    ""
  );

  // Related commands
  sections.push(
    "## Related Commands",
    "- `get_next_task` - Get next recommended task to work on",
    "- `update_task_lifecycle` - Update task progress and phase",
    "- `expand_task` - Further break down complex tasks",
    "- `analyze_task_complexity` - Get detailed complexity analysis",
    "- `list_ai_tasks` - View all tasks for this feature"
  );

  return sections.join("\n");
}

// Tool definition
export const addFeatureTool: ToolDefinition<
  AddFeatureArgs,
  z.infer<typeof AddFeatureOutputSchema>
> = {
  name: "add_feature",
  title: "Add Feature",
  description:
    "Add a new feature to an existing PRD or project, analyze its impact, and expand it into actionable tasks with complete lifecycle management",
  schema: addFeatureSchema as unknown as ToolSchema<AddFeatureArgs>,
  outputSchema: AddFeatureOutputSchema,
  annotations: ANNOTATION_PATTERNS.aiOperation,
  examples: [
    {
      name: "Add user authentication feature",
      description: "Add a new user authentication feature to an existing project",
      args: {
        featureIdea: "User Authentication System",
        description:
          "Implement a comprehensive user authentication system with login, registration, password reset, and multi-factor authentication",
        requestedBy: "product-manager",
        businessJustification: "Required for user security and personalization features",
        targetUsers: ["end-users", "administrators"],
        autoApprove: true,
        expandToTasks: true,
        createLifecycle: true,
      },
    },
  ],
};

// Export the execution function for the tool registry
export { executeAddFeature };
