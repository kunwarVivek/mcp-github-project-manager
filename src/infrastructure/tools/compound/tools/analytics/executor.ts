import { AnalyticsService } from "../../../../../services/AnalyticsService";
import { compactStatusDraft } from "../../../../../services/briefs/helpers";
import { createGitHubFactory } from "../../../tool-factory";
import { unknownAction } from "../../shared/errors";
import { getBriefService } from "../../shared/services";
import type { AnalyticsArgs } from "./schema";

export async function executeAnalytics(args: AnalyticsArgs): Promise<unknown> {
  switch (args.action) {
    case "sprint_velocity":
      return new AnalyticsService(createGitHubFactory()).sprintVelocity(args);
    case "sprint_burndown":
      return new AnalyticsService(createGitHubFactory()).sprintBurndown(args);
    case "cycle_time":
      return new AnalyticsService(createGitHubFactory()).cycleTime(args);
    case "throughput":
      return new AnalyticsService(createGitHubFactory()).throughput(args);
    case "project_summary":
      return new AnalyticsService(createGitHubFactory()).projectSummary(args);
    case "milestone_health":
      return getBriefService().milestoneHealth(args.projectId, args.milestone);
    case "sprint_health":
      return getBriefService().sprintHealth(args.projectId, args.sprintId);
    case "release_readiness":
      return getBriefService().releaseReadiness(args.projectId, args.milestone);
    case "status_draft":
      return compactStatusDraft(await getBriefService().statusUpdateDraft(args.projectId));
    case "sprint_plan_preview":
      return getBriefService().sprintPlanPreview(args.projectId, {
        capacity: args.capacity,
        sprintId: args.sprintId,
      });
    default:
      return unknownAction("analytics", (args as { action: string }).action);
  }
}
