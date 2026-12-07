import { z } from "zod";

export const aiPlanSchema = z
  .object({
    /**
     * Agent this call is made on behalf of. When present, the server debits
     * the tokens it spends to that agent's budget. Optional: these tools are
     * also called directly by humans, where there is nothing to debit.
     */
    agentId: z.string().optional(),
    action: z
      .enum([
        "calculate_capacity",
        "prioritize_backlog",
        "assess_risk",
        "suggest_composition",
        "generate_roadmap",
        "generate_visualization",
      ])
      .describe("The AI planning operation to perform"),
    // calculate_capacity (SprintCapacityInputSchema)
    velocity: z.union([z.number(), z.literal("auto")]).optional(),
    sprintDurationDays: z.number().optional(),
    teamMembers: z
      .array(
        z.object({
          name: z.string(),
          role: z.string().optional(),
          availabilityPercent: z.number().optional(),
          skills: z.array(z.string()).optional(),
          timezone: z.string().optional(),
          hoursPerDay: z.number().optional(),
          daysOff: z.number().optional(),
        })
      )
      .optional(),
    historicalSprints: z
      .array(
        z.object({
          sprintId: z.string(),
          name: z.string().optional(),
          startDate: z.string(),
          endDate: z.string(),
          plannedPoints: z.number(),
          completedPoints: z.number(),
          totalIssues: z.number(),
          completedIssues: z.number(),
          carryoverIssues: z.number().optional(),
          averageCycleTimeDays: z.number().optional(),
          teamSize: z.number().optional(),
        })
      )
      .optional(),
    // prioritize_backlog (BacklogPrioritizationInputSchema)
    backlogItems: z
      .array(
        z.object({
          id: z.string(),
          title: z.string(),
          description: z.string().optional(),
          points: z.number().optional(),
          priority: z.enum(["critical", "high", "medium", "low"]).optional(),
          labels: z.array(z.string()).optional(),
          dependencies: z.array(z.string()).optional(),
        })
      )
      .optional(),
    sprintCapacity: z.number().optional(),
    businessGoals: z.array(z.string()).optional(),
    riskTolerance: z.enum(["high", "medium", "low"]).optional(),
    // assess_risk (SprintRiskInputSchema)
    sprintItems: z
      .array(
        z.object({
          id: z.string(),
          title: z.string(),
          description: z.string().optional(),
          points: z.number().optional(),
          priority: z.enum(["critical", "high", "medium", "low"]).optional(),
          labels: z.array(z.string()).optional(),
          dependencies: z.array(z.string()).optional(),
        })
      )
      .optional(),
    capacity: z
      .object({
        totalPoints: z.number(),
        recommendedLoad: z.number(),
        teamAvailability: z.unknown(),
        buffer: z.object({
          percentage: z.number(),
          reasoning: z.string(),
        }),
        confidence: z.unknown(),
      })
      .optional(),
    // suggest_composition uses backlogItems, velocity, sprintDurationDays, teamMembers, businessGoals, riskTolerance (all above)
    // generate_roadmap (RoadmapGenerationInputSchema)
    requirements: z
      .union([
        z.string(),
        z.array(
          z.object({
            id: z.string().optional(),
            title: z.string(),
            description: z.string().optional(),
            priority: z.enum(["critical", "high", "medium", "low"]).optional(),
            estimatedPoints: z.number().optional(),
            category: z.string().optional(),
          })
        ),
      ])
      .optional(),
    constraints: z
      .object({
        timeline: z.string().optional(),
        teamSize: z.number().optional(),
        velocity: z.number().optional(),
        sprintDurationWeeks: z.number().optional(),
      })
      .optional(),
    businessContext: z.string().optional(),
    // generate_visualization — takes a roadmap object as input
    roadmap: z
      .object({
        title: z.string(),
        summary: z.string().optional(),
        phases: z.array(z.unknown()),
        milestones: z.array(z.unknown()).optional(),
        timeline: z.unknown().optional(),
        confidence: z.unknown().optional(),
      })
      .optional(),
    // assess_risk also uses dependencies
    dependencies: z
      .array(
        z.object({
          fromItemId: z.string(),
          toItemId: z.string(),
          type: z.enum(["blocks", "depends_on", "related_to"]),
          description: z.string().optional(),
          confidence: z.number(),
        })
      )
      .optional(),
    // generate_roadmap against an EXISTING project: the plan is generated
    // from the issues already in the project, and (with apply) the
    // milestones are created and assigned to those issues.
    projectId: z.string().optional(),
    projectTitle: z.string().optional(),
    projectDescription: z.string().optional(),
    sprintDurationWeeks: z.number().optional(),
    targetMilestones: z.number().optional(),
    apply: z
      .boolean()
      .optional()
      .describe(
        "generate_roadmap only: create the milestones in GitHub and assign them to the project's issues. Requires projectId. Omitted = preview only."
      ),
  })
  .describe(
    "AI Planning — sprint capacity, backlog prioritization, risk assessment, sprint composition, roadmap generation"
  );

export type AiPlanArgs = z.infer<typeof aiPlanSchema>;
