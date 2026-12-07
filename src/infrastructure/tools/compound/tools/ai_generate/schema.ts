import { z } from "zod";

export const aiGenerateSchema = z
  .object({
    /**
     * Agent this call is made on behalf of. When present, the server debits
     * the tokens it spends to that agent's budget. Optional: these tools are
     * also called directly by humans, where there is nothing to debit.
     */
    agentId: z.string().optional(),
    action: z
      .enum([
        "generate_prd",
        "enhance_prd",
        "parse_prd",
        "add_feature",
        "get_next_task",
        "analyze_complexity",
        "expand_task",
        "create_traceability_matrix",
        "materialize_tasks",
      ])
      .describe("The AI generation operation to perform"),
    // generate_prd
    projectIdea: z.string().optional(),
    projectName: z.string().optional(),
    targetUsers: z.array(z.string()).optional(),
    timeline: z.string().optional(),
    complexity: z.enum(["low", "medium", "high"]).optional(),
    author: z.string().optional(),
    stakeholders: z.array(z.string()).optional(),
    includeResearch: z.boolean().optional(),
    industryContext: z.string().optional(),
    // enhance_prd
    prdContent: z.string().optional(),
    enhancementType: z
      .enum(["comprehensive", "technical", "user_focused", "business_focused"])
      .optional(),
    focusAreas: z.array(z.string()).optional(),
    targetAudience: z.enum(["technical", "business", "mixed"]).optional(),
    addMissingElements: z.boolean().optional(),
    improveExisting: z.boolean().optional(),
    validateQuality: z.boolean().optional(),
    // parse_prd
    maxTasks: z.number().optional(),
    includeSubtasks: z.boolean().optional(),
    autoEstimate: z.boolean().optional(),
    autoPrioritize: z.boolean().optional(),
    autoDetectDependencies: z.boolean().optional(),
    targetComplexity: z.number().optional(),
    teamSkills: z.array(z.string()).optional(),
    projectType: z.string().optional(),
    createLifecycle: z.boolean().optional(),
    createTraceabilityMatrix: z.boolean().optional(),
    includeUseCases: z.boolean().optional(),
    projectId: z.string().optional(),
    enhancedGeneration: z.boolean().optional(),
    contextLevel: z.enum(["minimal", "standard", "full"]).optional(),
    includeBusinessContext: z.boolean().optional(),
    includeTechnicalContext: z.boolean().optional(),
    includeImplementationGuidance: z.boolean().optional(),
    // add_feature
    featureIdea: z.string().optional(),
    description: z.string().optional(),
    targetProject: z.string().optional(),
    businessJustification: z.string().optional(),
    requestedBy: z.string().optional(),
    autoApprove: z.boolean().optional(),
    expandToTasks: z.boolean().optional(),
    // get_next_task
    featureId: z.string().optional(),
    assignee: z.string().optional(),
    sprintCapacity: z.number().optional(),
    currentPhase: z.enum(["planning", "development", "testing", "review", "deployment"]).optional(),
    excludeBlocked: z.boolean().optional(),
    maxComplexity: z.number().optional(),
    includeAnalysis: z.boolean().optional(),
    limit: z.number().optional(),
    // analyze_complexity
    taskTitle: z.string().optional(),
    taskDescription: z.string().optional(),
    currentEstimate: z.number().optional(),
    teamExperience: z.enum(["junior", "mid", "senior", "mixed"]).optional(),
    projectContext: z.string().optional(),
    includeBreakdown: z.boolean().optional(),
    includeRisks: z.boolean().optional(),
    includeRecommendations: z.boolean().optional(),
    // expand_task
    currentComplexity: z.number().optional(),
    maxSubtasks: z.number().optional(),
    maxDepth: z.number().optional(),
    includeEstimates: z.boolean().optional(),
    includeDependencies: z.boolean().optional(),
    includeAcceptanceCriteria: z.boolean().optional(),
    // create_traceability_matrix
    features: z
      .array(
        z.object({
          id: z.string(),
          title: z.string(),
          description: z.string(),
          priority: z.enum(["critical", "high", "medium", "low"]),
          userStories: z.array(z.string()),
          acceptanceCriteria: z.array(z.string()),
          estimatedComplexity: z.number(),
        })
      )
      .optional(),
    tasks: z
      .array(
        z.object({
          id: z.string().optional(),
          title: z.string(),
          description: z.string(),
          complexity: z.number().optional(),
          estimatedHours: z.number().optional(),
          priority: z.enum(["critical", "high", "medium", "low"]).optional(),
          dependencies: z
            .array(
              z.object({
                id: z.string(),
                type: z.enum(["blocks", "depends_on", "related_to"]).optional(),
                description: z.string().optional(),
              })
            )
            .optional(),
          acceptanceCriteria: z
            .array(
              z.object({
                description: z.string(),
              })
            )
            .optional(),
          tags: z.array(z.string()).optional(),
        })
      )
      .optional(),
    includeTraceabilityLinks: z.boolean().optional(),
    includeCoverageAnalysis: z.boolean().optional(),
    validateCompleteness: z.boolean().optional(),
    // materialize_tasks — creates GitHub issues from generated tasks
    labelPrefix: z
      .string()
      .optional()
      .describe('Label prefix for materialized issues (e.g. "ai-generated")'),
    addToProject: z
      .boolean()
      .optional()
      .describe("Whether to add created issues to the specified projectId"),
    dryRun: z.boolean().optional().describe("materialize_tasks: return the plan and write nothing"),
  })
  .describe(
    "AI Generation — PRD generation/enhancement/parsing, feature management, task analysis, task materialization"
  );

export type AiGenerateArgs = z.infer<typeof aiGenerateSchema>;
