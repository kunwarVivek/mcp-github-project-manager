import type { ActionOutcome } from "../../../../../domain/contract";
import type { TeamMember } from "../../../../../domain/sprint-planning-types";
import { AIServiceFactory } from "../../../../../services/ai/AIServiceFactory";
import { BacklogPrioritizer } from "../../../../../services/ai/BacklogPrioritizer";
import {
  type CalibrationSource,
  lazyCalibration,
} from "../../../../../services/ai/CalibrationLedger";
import { RoadmapAIService } from "../../../../../services/ai/RoadmapAIService";
import { SprintCapacityAnalyzer } from "../../../../../services/ai/SprintCapacityAnalyzer";
import { SprintRiskAssessor } from "../../../../../services/ai/SprintRiskAssessor";
import { SprintSuggestionService } from "../../../../../services/ai/SprintSuggestionService";
import { RoadmapPlanningService } from "../../../../../services/RoadmapPlanningService";
import { calibrationLedgerFor } from "../../../../history/calibrationLedgers";
import { getSharedAgentStore } from "../../../shared-services";
import { createGitHubFactory } from "../../../tool-factory";
import { guarded, requireAIModel, withMeta, writeOutcome } from "../../shared/ai";
import { nextAction } from "../../shared/contract";
import { unknownAction } from "../../shared/errors";
import { getPMS, memoOnPMS } from "../../shared/services";
import { type AiPlanArgs, aiPlanTool } from "./schema";

const getRoadmapPlanningService = memoOnPMS(
  (pms) => new RoadmapPlanningService(AIServiceFactory.getInstance(), pms)
);

/** The repository's estimate-vs-actual history, resolved on first use (planning still answers without it). */
function planningCalibration(): CalibrationSource {
  return lazyCalibration(() =>
    calibrationLedgerFor(createGitHubFactory(), () => getSharedAgentStore().listAgents())
  );
}

const DAY_MS = 86_400_000;

/** Whole days between two ISO dates (at least one). */
const daysBetween = (startDate: string, endDate: string): number =>
  Math.max(1, Math.round((Date.parse(endDate) - Date.parse(startDate)) / DAY_MS));

/** The services take availability as a 0-1 fraction; the tool speaks percent. */
const toTeamMember = (m: AiPlanTeamMember): TeamMember => ({
  id: m.id ?? m.name,
  name: m.name,
  availability: m.availabilityPercent / 100,
  skills: m.skills,
});

type AiPlanTeamMember = {
  id?: string;
  name: string;
  availabilityPercent: number;
  skills?: string[];
};

export async function executeAiPlan(args: AiPlanArgs): Promise<unknown> {
  switch (args.action) {
    case "calculate_capacity":
      return guarded(args.action, () =>
        withMeta(() =>
          new SprintCapacityAnalyzer(planningCalibration()).calculateCapacity({
            velocity: args.velocity,
            sprintDurationDays: args.sprintDurationDays,
            teamMembers: args.teamMembers.map(toTeamMember),
            historicalSprints: args.historicalSprints?.map((s) => ({
              sprintId: s.sprintId,
              sprintName: s.name ?? s.sprintId,
              plannedPoints: s.plannedPoints,
              completedPoints: s.completedPoints,
              durationDays: s.durationDays ?? daysBetween(s.startDate, s.endDate),
              startDate: s.startDate,
              endDate: s.endDate,
            })),
          })
        )
      );

    case "prioritize_backlog":
      return guarded(args.action, () =>
        new BacklogPrioritizer().prioritize({
          backlogItems: args.backlogItems,
          sprintCapacity: args.sprintCapacity,
          businessGoals: args.businessGoals,
          riskTolerance: args.riskTolerance,
        })
      );

    case "assess_risk":
      return guarded(args.action, () =>
        new SprintRiskAssessor().assessRisks({
          sprintItems: args.sprintItems,
          sprintCapacity: args.capacity,
          dependencies: args.dependencies?.map((d) => ({
            fromTaskId: d.fromItemId,
            toTaskId: d.toItemId,
            type: d.type,
            confidence: d.confidence,
            reasoning: d.description ?? "",
            isImplicit: false,
          })),
        })
      );

    case "suggest_composition":
      return guarded(args.action, () =>
        new SprintSuggestionService(undefined, planningCalibration()).suggestSprintComposition({
          backlogItems: args.backlogItems,
          velocity: args.velocity,
          sprintDurationDays: args.sprintDurationDays,
          teamMembers: args.teamMembers?.map(toTeamMember),
          businessGoals: args.businessGoals,
          riskTolerance: args.riskTolerance,
        })
      );

    case "generate_roadmap":
      return guarded(args.action, () =>
        new RoadmapAIService().generateRoadmap({
          requirements: args.requirements,
          constraints: args.constraints,
          businessContext: args.businessContext,
        })
      );

    case "plan_project_roadmap":
      return guarded(`project:${args.projectId}`, async (): Promise<ActionOutcome> => {
        requireAIModel();
        const applied = args.apply === true;
        const planner = getRoadmapPlanningService();
        const projectTitle =
          args.projectTitle ?? (await getPMS().projects.getProject(args.projectId))?.title;
        const plan = await planner.generateRoadmap({
          projectId: args.projectId,
          projectTitle: projectTitle ?? "Project",
          projectDescription: args.projectDescription,
          sprintDurationWeeks: args.sprintDurationWeeks,
          targetMilestones: args.targetMilestones,
        });
        const written = await planner.createRoadmapInGitHub({
          projectId: args.projectId,
          roadmap: plan,
          apply: args.apply,
        });
        return writeOutcome({
          data: {
            mode: written.mode,
            plan: { roadmap: plan.roadmap, milestones: plan.milestones, sprints: plan.sprints },
            discardedIssueIds: plan.discardedIssueIds,
            itemsConsidered: plan.itemsConsidered,
            createdMilestones: written.createdMilestones,
            updatedIssues: written.updatedIssues,
            changes: written.changes,
            meta: plan.meta,
          },
          // `written.changes.failures` already holds the project-level and per-write failures.
          changes: [written.changes],
          succeeded: !applied || written.createdMilestones > 0,
          applied,
          nextActions:
            !applied && written.changes.proposed.length > 0
              ? [
                  nextAction(
                    aiPlanTool,
                    { ...args, apply: true },
                    "Create the planned milestones and assign the issues (plans again; this preview is not reused)"
                  ),
                ]
              : [],
        });
      });

    case "generate_visualization":
      return guarded(args.action, () =>
        withMeta(() => new RoadmapAIService().generateVisualizationData(args.roadmap))
      );

    default:
      return unknownAction("ai_plan", (args as { action: string }).action);
  }
}
