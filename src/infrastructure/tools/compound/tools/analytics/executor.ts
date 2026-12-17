import { AnalyticsService } from "../../../../../services/AnalyticsService";
import { compactStatusDraft } from "../../../../../services/briefs/helpers";
import { createGitHubFactory } from "../../../tool-factory";
import { unknownAction } from "../../shared/errors";
import { getBriefService } from "../../shared/services";
import type { AnalyticsArgs } from "./schema";

export async function executeAnalytics(args: AnalyticsArgs): Promise<unknown> {
  switch (args.action) {
    case "sprint_velocity":
      return getBriefService().sprintVelocityReport(args.projectId, { lastN: args.lastN });
    case "sprint_burndown":
      return getBriefService().sprintBurndownReport(args.projectId, args.sprintId);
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
    case "exec_summary":
      return getBriefService().execSummary(args.projectId);
    case "standup":
      return getBriefService().standup(args.projectId);
    case "capacity":
      return getBriefService().capacity(args.projectId);
    case "assignment_plan":
      return getBriefService().assignmentPlan(args.projectId, { agentIds: args.agentIds });
    case "agent_scorecards":
      return getBriefService().agentScorecards(args.projectId, { days: args.days });
    case "trends":
      return getBriefService().trends(args.projectId, { periodDays: args.periodDays });
    case "backlog_health":
      return getBriefService().backlogHealth(args.projectId);
    case "prd_funnel":
      return getBriefService().prdFunnel(args.projectId);
    case "critical_path":
      return getBriefService().criticalPath(args.projectId);
    case "bottlenecks":
      return getBriefService().bottlenecks(args.projectId);
    case "inflight_etas":
      return getBriefService().inflightEtas(args.projectId);
    case "policy_vs_actual":
      return getBriefService().policyVsActual(args.projectId);
    default:
      return unknownAction("analytics", (args as { action: string }).action);
  }
}
