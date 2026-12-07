import { AIServiceFactory } from "../../../../../services/ai/AIServiceFactory";
import { RoadmapPlanningService } from "../../../../../services/RoadmapPlanningService";
import {
  executeGenerateRoadmap,
  executeGenerateRoadmapVisualization,
} from "../../../roadmap-ai-tools";
import {
  executeAssessSprintRisk,
  executeCalculateSprintCapacity,
  executePrioritizeBacklog,
  executeSuggestSprintComposition,
} from "../../../sprint-ai-tools";
import { unknownAction } from "../../shared/errors";
import { route } from "../../shared/routing";
import { toPlain } from "../../shared/serialization";
import { getPMS, memoOnPMS } from "../../shared/services";
import type { AiPlanArgs } from "./schema";

const getRoadmapPlanningService = memoOnPMS(
  (pms) => new RoadmapPlanningService(AIServiceFactory.getInstance(), pms)
);

export async function executeAiPlan(args: AiPlanArgs): Promise<unknown> {
  const { action, ...rest } = args;

  switch (action) {
    case "calculate_capacity":
      return route(executeCalculateSprintCapacity, rest);
    case "prioritize_backlog":
      return route(executePrioritizeBacklog, rest);
    case "assess_risk":
      return route(executeAssessSprintRisk, rest);
    case "suggest_composition":
      return route(executeSuggestSprintComposition, rest);
    case "generate_roadmap":
      // Two shapes of the same request:
      // - no projectId: plan a roadmap from a free-form brief (AI only).
      // - projectId: plan from the issues ALREADY in that project, and with
      //   apply also create the milestones and assign them to those
      //   issues. The project id is what makes the persistence land on the
      //   right project instead of only on the repository.
      if (rest.projectId) {
        const planner = getRoadmapPlanningService();
        const projectTitle =
          rest.projectTitle ??
          (await getPMS().projects.getProject(rest.projectId))?.title ??
          "Project";
        const plan = await planner.generateRoadmap({
          projectId: rest.projectId,
          projectTitle,
          projectDescription: rest.projectDescription,
          sprintDurationWeeks: rest.sprintDurationWeeks,
          targetMilestones: rest.targetMilestones,
        });
        const written = await planner.createRoadmapInGitHub({
          projectId: rest.projectId,
          roadmap: plan,
          apply: rest.apply,
        });
        return toPlain({ ...plan, written });
      }
      return route(executeGenerateRoadmap, rest);
    case "generate_visualization":
      return route(executeGenerateRoadmapVisualization, rest);
    default:
      unknownAction("ai_plan", action);
  }
}
