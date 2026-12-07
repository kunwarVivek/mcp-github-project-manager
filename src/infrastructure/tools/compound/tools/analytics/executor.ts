import { AnalyticsService } from "../../../../../services/AnalyticsService";
import { createGitHubFactory } from "../../../tool-factory";
import { need, unknownAction } from "../../shared/errors";
import type { AnalyticsArgs } from "./schema";

export async function executeAnalytics(args: AnalyticsArgs): Promise<unknown> {
  const { action } = args;
  const projectId = need(args.projectId, "projectId", "analytics", action);
  const service = new AnalyticsService(createGitHubFactory());

  switch (action) {
    case "sprint_velocity":
      return service.sprintVelocity({ projectId, lastN: args.lastN });
    case "sprint_burndown":
      return service.sprintBurndown({ projectId, sprintId: args.sprintId });
    case "cycle_time":
      return service.cycleTime({ projectId, sinceDays: args.sinceDays });
    case "throughput":
      return service.throughput({ projectId, sinceDays: args.sinceDays, bucket: args.bucket });
    case "project_summary":
      return service.projectSummary({ projectId });
    default:
      unknownAction("analytics", action);
  }
}
