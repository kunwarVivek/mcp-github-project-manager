import { z } from "zod";
import { actionOutcomeSchema } from "../../../../../domain/contract";
import { AIResponseMetaSchema } from "../../../../../services/ai/context/response-meta";
import {
  RoadmapOutputSchema,
  SprintCapacityOutputSchema,
} from "../../../schemas/sprint-roadmap-schemas";
import { agentIdInput, applyInput } from "../../shared/ai";
import { defineAction, defineSpecTool } from "../../shared/spec";

/** Every planning result carries the grounded-AI `meta` (ADR-013); the rest of the shape is the plan. */
const planSchema = z.looseObject({ meta: AIResponseMetaSchema });

const isoDate = z.string().refine((value) => !Number.isNaN(Date.parse(value)), {
  message: "must be an ISO 8601 date such as 2026-01-05",
});

const priorityTier = z.enum(["critical", "high", "medium", "low"]);
const riskTolerance = z.enum(["high", "medium", "low"]);

const teamMember = z.object({
  name: z.string().min(1),
  id: z.string().min(1).optional().describe("Defaults to the name"),
  availabilityPercent: z
    .number()
    .min(0)
    .max(100)
    .default(100)
    .describe("Share of the sprint the member is available (0-100)"),
  skills: z.array(z.string()).optional(),
});

const backlogItem = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string().optional(),
  points: z.number().min(0).optional(),
  priority: priorityTier.optional(),
  labels: z.array(z.string()).optional(),
  dependencies: z.array(z.string()).optional().describe("Ids of the items this one depends on"),
});

const calculateCapacity = defineAction({
  name: "calculate_capacity",
  effect: "read",
  summary:
    "Compute a sprint's capacity in points from velocity and team availability, with a buffer and confidence (pure computation)",
  input: z.strictObject({
    velocity: z
      .union([z.number().positive(), z.literal("auto")])
      .default("auto")
      .describe("Points per sprint, or 'auto' to derive it from historicalSprints"),
    sprintDurationDays: z.number().int().positive().default(14),
    teamMembers: z.array(teamMember).min(1),
    historicalSprints: z
      .array(
        z.object({
          sprintId: z.string(),
          name: z.string().optional(),
          startDate: isoDate,
          endDate: isoDate,
          plannedPoints: z.number().min(0),
          completedPoints: z.number().min(0),
          durationDays: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Defaults to endDate - startDate in days"),
        })
      )
      .optional(),
  }),
  output: planSchema,
});

const prioritizeBacklog = defineAction({
  name: "prioritize_backlog",
  effect: "read",
  summary:
    "Rank backlog items by value, risk and dependencies for a sprint capacity (priority labels stand in without an AI key)",
  input: z.strictObject({
    backlogItems: z.array(backlogItem).min(1),
    sprintCapacity: z.number().positive().describe("Points the sprint can take"),
    businessGoals: z.array(z.string()).optional(),
    riskTolerance: riskTolerance.optional(),
    ...agentIdInput,
  }),
  output: planSchema,
});

const assessRisk = defineAction({
  name: "assess_risk",
  effect: "read",
  summary:
    "Assess a sprint plan's scope, dependency, capacity and technical risks with mitigations (an algorithmic assessment stands in without an AI key)",
  input: z.strictObject({
    sprintItems: z.array(backlogItem).min(1),
    capacity: SprintCapacityOutputSchema.optional().describe(
      "The result of calculate_capacity; without it capacity risks are not evaluated"
    ),
    dependencies: z
      .array(
        z.object({
          fromItemId: z.string(),
          toItemId: z.string(),
          type: z.enum(["blocks", "depends_on", "related_to"]),
          description: z.string().optional(),
          confidence: z.number().min(0).max(1),
        })
      )
      .optional(),
    ...agentIdInput,
  }),
  output: planSchema,
});

const suggestComposition = defineAction({
  name: "suggest_composition",
  effect: "read",
  summary:
    "Pick the backlog items that fit a sprint's velocity and dependencies, with reasoning, utilization and risks",
  input: z.strictObject({
    backlogItems: z.array(backlogItem).min(1),
    velocity: z.number().positive().describe("Points per sprint"),
    sprintDurationDays: z.number().int().positive().default(14),
    teamMembers: z.array(teamMember).optional(),
    businessGoals: z.array(z.string()).optional(),
    riskTolerance: riskTolerance.optional(),
    ...agentIdInput,
  }),
  output: planSchema,
});

const generateRoadmap = defineAction({
  name: "generate_roadmap",
  effect: "read",
  summary:
    "Turn requirements (text or items) into a phased roadmap with milestones and dependencies; nothing is written (plan_project_roadmap plans from a project's issues)",
  input: z.strictObject({
    requirements: z
      .union([
        z.string().min(1),
        z
          .array(
            z.object({
              id: z.string().optional(),
              title: z.string().min(1),
              description: z.string().optional(),
              priority: priorityTier.optional(),
              estimatedPoints: z.number().optional(),
              category: z.string().optional(),
            })
          )
          .min(1),
      ])
      .describe("Free-form requirements text, or a list of requirement items"),
    constraints: z
      .object({
        timeline: z.string().optional(),
        teamSize: z.number().int().positive().optional(),
        velocity: z.number().positive().optional(),
        sprintDurationWeeks: z.number().int().positive().optional(),
      })
      .optional(),
    businessContext: z.string().optional(),
    ...agentIdInput,
  }),
  output: planSchema,
});

const planProjectRoadmap = defineAction({
  name: "plan_project_roadmap",
  effect: "write",
  summary:
    "Plan milestones from the issues already in a project; with apply: true create them and assign the issues, reporting every failed target",
  input: z.strictObject({
    projectId: z.string().min(1).describe("GitHub Project (v2) node id whose issues are planned"),
    projectTitle: z.string().optional().describe("Defaults to the project's title"),
    projectDescription: z.string().optional(),
    sprintDurationWeeks: z.number().int().positive().optional(),
    targetMilestones: z.number().int().positive().optional(),
    ...applyInput,
    ...agentIdInput,
  }),
  output: actionOutcomeSchema(z.looseObject({})),
});

const generateVisualization = defineAction({
  name: "generate_visualization",
  effect: "read",
  summary:
    "Convert a roadmap from generate_roadmap into Gantt-ready phases, milestones and dependency edges (pure computation)",
  input: z.strictObject({
    roadmap: RoadmapOutputSchema.describe("The result of generate_roadmap"),
  }),
  output: planSchema,
});

export const aiPlanTool = defineSpecTool("ai_plan", [
  calculateCapacity,
  prioritizeBacklog,
  assessRisk,
  suggestComposition,
  generateRoadmap,
  planProjectRoadmap,
  generateVisualization,
] as const);

export const aiPlanSchema = aiPlanTool.schema;

export type AiPlanArgs = z.infer<typeof aiPlanSchema>;
