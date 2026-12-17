import { z } from "zod";
import {
  actionOutcomeSchema,
  ListViewSchema,
  listResultSchema,
} from "../../../../../domain/contract";
import { AIResponseMetaSchema } from "../../../../../services/ai/context/response-meta";
import { agentIdInput, applyInput } from "../../shared/ai";
import { defineAction, defineSpecTool } from "../../shared/spec";

/** Every analysis result carries the grounded-AI `meta` (ADR-013); the rest of the shape is the analysis. */
const analysisSchema = z.looseObject({ meta: AIResponseMetaSchema });

const outcomeSchema = actionOutcomeSchema(z.looseObject({}));

/** A stored PRD is a GitHub issue; its canonical id is the issue number as a digit string. */
const prdReference = z
  .string()
  .regex(/^[1-9]\d*$/, 'must be a GitHub issue number as a digit string such as "42"')
  .describe('The PRD issue number as a digit string, e.g. "42"');

const priorityTier = z.enum(["critical", "high", "medium", "low"]);

/**
 * A task as `generate_tasks` produces it and `materialize_tasks` consumes it:
 * what `generate_tasks` returns can be passed on unchanged (unknown keys are ignored).
 */
const taskSchema = z.object({
  id: z.string().optional().describe("Task id other tasks' dependencies refer to"),
  title: z.string().min(1),
  description: z.string(),
  complexity: z.number().optional(),
  estimatedHours: z.number().optional(),
  priority: z.string().optional(),
  dependencies: z
    .array(
      z.object({
        id: z.string(),
        type: z.string().optional(),
        description: z.string().optional(),
      })
    )
    .optional(),
  acceptanceCriteria: z
    .array(
      z.object({
        id: z.string().optional(),
        description: z.string(),
        completed: z.boolean().optional(),
      })
    )
    .optional(),
  tags: z.array(z.string()).optional(),
});

const draftPrd = defineAction({
  name: "draft_prd",
  effect: "write",
  summary:
    "Draft a PRD grounded on the real backlog and sprint; with apply: true store it as a 'prd' issue and return its number",
  input: z.strictObject({
    projectIdea: z.string().min(20).describe("The project idea or concept to write the PRD for"),
    projectName: z.string().min(3).describe("Name of the project (becomes the PRD title)"),
    author: z.string().min(1).describe("Author recorded in the PRD"),
    targetUsers: z.array(z.string()).optional(),
    timeline: z.string().optional().describe('Expected timeline, e.g. "3 months"'),
    complexity: z.enum(["low", "medium", "high"]).optional(),
    stakeholders: z.array(z.string()).optional(),
    industryContext: z
      .string()
      .min(1)
      .optional()
      .describe("Industry or domain the project belongs to; the PRD is written for it"),
    includeResearch: z
      .boolean()
      .optional()
      .describe(
        "Add market and competitive research (uses the research model role, else the prd role); without a configured research or prd model the PRD is drafted without it and says so"
      ),
    ...applyInput,
    ...agentIdInput,
  }),
  output: outcomeSchema,
});

const getPrd = defineAction({
  name: "get_prd",
  effect: "read",
  summary:
    "Read a stored PRD (its markdown, title, state and URL) by issue number, with the tasks materialized from it (its sub-issues)",
  input: z.strictObject({ prd: prdReference }),
  output: outcomeSchema,
});

const revisePrd = defineAction({
  name: "revise_prd",
  effect: "write",
  summary:
    "Revise a stored PRD with the model; with apply: true write the revision back to the PRD issue",
  input: z.strictObject({
    prd: prdReference,
    enhancementType: z
      .enum(["comprehensive", "technical", "user_focused", "business_focused"])
      .default("comprehensive"),
    focusAreas: z.array(z.string()).optional().describe("Sections or topics to concentrate on"),
    ...applyInput,
    ...agentIdInput,
  }),
  output: outcomeSchema,
});

const generateTasks = defineAction({
  name: "generate_tasks",
  effect: "read",
  summary:
    "Break a PRD into a task plan with dependencies and estimates: a stored PRD (prd) or PRD text (prdContent), exactly one (nothing is written; the result's nextActions carry the materialize_tasks call that creates the issues)",
  input: z.strictObject({
    prd: prdReference.optional().describe("Stored PRD issue number; give this or prdContent"),
    prdContent: z
      .string()
      .min(100)
      .optional()
      .describe("PRD text (markdown, text or JSON) to plan from; give this or prd"),
    teamSkills: z
      .array(z.string())
      .optional()
      .describe("Skills the team has; the plan is written for a team that can staff them"),
    targetComplexity: z
      .number()
      .int()
      .min(1)
      .max(10)
      .optional()
      .describe(
        "Maximum complexity (1-10) of any one task; larger work is split, tasks above it are dropped"
      ),
    maxTasks: z.number().int().min(1).max(50).optional().describe("Upper bound on the task count"),
    includeSubtasks: z.boolean().optional(),
    projectId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "GitHub Project (v2) node id the plan will be materialized into; fills the recommended materialize_tasks call"
      ),
    ...agentIdInput,
  }),
  output: analysisSchema,
});

const addFeature = defineAction({
  name: "add_feature",
  effect: "read",
  summary:
    "Analyse a feature request and plan its tasks and lifecycle in memory (nothing is written to GitHub)",
  input: z.strictObject({
    featureIdea: z.string().min(10).describe("The feature idea or title"),
    description: z.string().min(20).describe("Detailed description of the feature"),
    requestedBy: z.string().min(1).describe("Person requesting the feature"),
    targetProject: z.string().optional().describe("GitHub project id the tasks are meant for"),
    businessJustification: z.string().optional(),
    targetUsers: z.array(z.string()).optional(),
    autoApprove: z.boolean().optional(),
    expandToTasks: z.boolean().optional(),
    createLifecycle: z.boolean().optional(),
    ...agentIdInput,
  }),
  output: analysisSchema,
});

const taskRecommendationSchema = z.looseObject({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  reason: z.string(),
  sprintFit: z
    .boolean()
    .optional()
    .describe("Only with capacity: the task fits in the capacity left when its turn came"),
});

const getNextTask = defineAction({
  name: "get_next_task",
  effect: "read",
  summary:
    "Rank the open, unblocked tasks of a project or repository and return the best ones to work on next (deterministic, no AI)",
  input: z.strictObject({
    projectId: z
      .string()
      .min(1)
      .optional()
      .describe("GitHub Project (v2) node id; without it the repository's open issues are ranked"),
    featureId: z.string().optional().describe("Only tasks labelled with this feature"),
    assignee: z.string().optional().describe("Only tasks assigned to this login"),
    teamSkills: z
      .array(z.string())
      .optional()
      .describe("Labels the team masters; matching tasks rank higher within a priority"),
    currentPhase: z.enum(["planning", "development", "testing", "review", "deployment"]).optional(),
    excludeBlocked: z.boolean().default(true),
    maxComplexity: z.number().int().min(1).max(10).optional(),
    limit: z.number().int().min(1).max(20).default(5).describe("Tasks to return (1-20)"),
    capacity: z
      .number()
      .positive()
      .optional()
      .describe(
        "Capacity in HOURS (not points): the returned tasks are packed greedily in rank order against their hour estimates and each gets sprintFit; tasks with no hour estimate never fit. The packed total is in `capacity`"
      ),
    view: ListViewSchema.default("summary").describe(
      "summary: id, title, priority, status, reason (default); detail: every field"
    ),
  }),
  output: listResultSchema(taskRecommendationSchema, {
    candidateCount: z
      .number()
      .int()
      .describe("Open candidates matching the filters, before blocker exclusion"),
    blockedCount: z.number().int().describe("Candidates dropped because an open issue blocks them"),
    source: z.enum(["project", "repository"]),
    capacity: z
      .object({ hours: z.number(), packedHours: z.number(), remainingHours: z.number() })
      .optional()
      .describe("Only with capacity: how many hours the returned tasks pack"),
  }),
});

const analyzeComplexity = defineAction({
  name: "analyze_complexity",
  effect: "read",
  summary:
    "Score one task's complexity and estimate its effort, risks and recommendations (nothing is written)",
  input: z.strictObject({
    taskTitle: z.string().min(3),
    taskDescription: z.string().min(10),
    currentEstimate: z.number().optional().describe("Current estimate in hours, if any"),
    teamExperience: z.enum(["junior", "mid", "senior", "mixed"]).optional(),
    projectContext: z.string().optional(),
    includeBreakdown: z.boolean().optional(),
    includeRisks: z.boolean().optional(),
    includeRecommendations: z.boolean().optional(),
    ...agentIdInput,
  }),
  output: analysisSchema,
});

const expandTask = defineAction({
  name: "expand_task",
  effect: "read",
  summary:
    "Split one complex task into subtasks with estimates, dependencies and acceptance criteria (nothing is written)",
  input: z.strictObject({
    taskTitle: z.string().min(3),
    taskDescription: z.string().min(10),
    currentComplexity: z.number().min(1).max(10),
    maxSubtasks: z.number().int().min(2).max(15).optional(),
    maxDepth: z.number().int().min(1).max(3).optional(),
    targetComplexity: z.number().min(1).max(5).optional(),
    includeEstimates: z.boolean().optional(),
    includeDependencies: z.boolean().optional(),
    includeAcceptanceCriteria: z.boolean().optional(),
    projectType: z.string().optional(),
    teamSkills: z.array(z.string()).optional(),
    ...agentIdInput,
  }),
  output: analysisSchema,
});

const createTraceabilityMatrix = defineAction({
  name: "create_traceability_matrix",
  effect: "read",
  summary:
    "Link a PRD's requirements to features, use cases and tasks and report coverage gaps (pure computation)",
  input: z.strictObject({
    projectId: z.string().min(1),
    prdContent: z.string().min(100).describe("PRD text to extract requirements from"),
    features: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        description: z.string(),
        priority: priorityTier,
        userStories: z.array(z.string()),
        acceptanceCriteria: z.array(z.string()),
        estimatedComplexity: z.number().min(1).max(10),
      })
    ),
    tasks: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        description: z.string(),
        complexity: z.number().min(1).max(10),
        estimatedHours: z.number(),
        priority: priorityTier,
      })
    ),
    includeUseCases: z.boolean().optional(),
    includeTraceabilityLinks: z.boolean().optional(),
    includeCoverageAnalysis: z.boolean().optional(),
    validateCompleteness: z.boolean().optional(),
  }),
  output: analysisSchema,
});

const materializeTasks = defineAction({
  name: "materialize_tasks",
  effect: "write",
  summary:
    "Create GitHub issues, milestones, sprints and blocked-by links for a task plan (idempotent; dryRun: true returns the plan and writes nothing)",
  input: z.strictObject({
    projectId: z.string().min(1).describe("GitHub Project (v2) node id the issues are added to"),
    tasks: z.array(taskSchema).min(1).describe("Tasks as returned by generate_tasks"),
    labelPrefix: z
      .string()
      .min(1)
      .optional()
      .describe('Label put on every created issue (default "ai-generated")'),
    addToProject: z
      .boolean()
      .optional()
      .describe("Add the created issues to the project (default true)"),
    prd: prdReference
      .optional()
      .describe(
        "Stored PRD the tasks belong to: its sections go into the issue bodies (wins over prdContent), every issue names it and becomes its sub-issue, and the same task title under another PRD is a separate issue"
      ),
    prdContent: z.string().optional().describe("PRD text whose sections go into the issue bodies"),
    dryRun: z.boolean().optional().describe("Return the plan and write nothing"),
  }),
  output: outcomeSchema,
});

export const aiGenerateTool = defineSpecTool("ai_generate", [
  draftPrd,
  getPrd,
  revisePrd,
  generateTasks,
  addFeature,
  getNextTask,
  analyzeComplexity,
  expandTask,
  createTraceabilityMatrix,
  materializeTasks,
] as const);

export const aiGenerateSchema = aiGenerateTool.schema;

export type AiGenerateArgs = z.infer<typeof aiGenerateSchema>;

/** One action's input as its spec validated it (the dispatch `action` and `agentId` are not the executor's concern). */
export type AiGenerateInput<A extends AiGenerateArgs["action"]> = Omit<
  Extract<AiGenerateArgs, { action: A }>,
  "action" | "agentId"
>;

/** `T` with the optional keys `K` resolved to required (their omitted-input defaults applied by the executor). */
export type WithDefaults<T, K extends keyof T> = Omit<T, K> & Required<Pick<T, K>>;
