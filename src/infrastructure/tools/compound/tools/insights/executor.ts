import type { Insight } from "../../../../../domain/insights/types";
import { resolveProjectId } from "../../../../../services/project/default-project";
import { nextAction, projectList } from "../../shared/contract";
import { unknownAction } from "../../shared/errors";
import { callerIdentity, getInsightService } from "../../shared/runtime";
import { type InsightsArgs, insightsTool } from "./schema";

const toSummary = (insight: Insight) => ({
  id: insight.id,
  type: insight.type,
  severity: insight.severity,
  score: insight.score,
  headline: insight.headline,
  subject: { kind: insight.subject.kind, ref: insight.subject.ref },
  roles: insight.roles,
  ...(insight.group === undefined ? {} : { group: insight.group }),
  next: insight.next,
});

export async function executeInsights(args: InsightsArgs): Promise<unknown> {
  const insights = getInsightService();

  switch (args.action) {
    case "list":
      return insights.list({
        projectId: resolveProjectId(args.projectId),
        role: args.role,
        minSeverity: args.minSeverity,
        types: args.types,
        limit: args.limit,
        cursor: args.cursor,
        fresh: args.fresh,
        agentId: args.agentId,
      });

    case "list_all": {
      const page = await insights.listAllPage(resolveProjectId(args.projectId), {
        limit: args.limit,
        cursor: args.cursor,
        fresh: args.fresh,
      });
      return projectList(page, args.view, toSummary);
    }

    case "ack":
      return insights.ack({
        projectId: resolveProjectId(args.projectId),
        insightId: args.insightId,
        role: args.role,
        by: callerIdentity(args.agentId),
        note: args.note,
        ttlHours: args.ttlHours,
      });

    case "snooze": {
      const outcome = await insights.snooze({
        projectId: resolveProjectId(args.projectId),
        insightId: args.insightId,
        role: args.role,
        until: args.until,
        by: callerIdentity(args.agentId),
        note: args.note,
      });
      if (!outcome.ok) return outcome;
      return {
        ...outcome,
        nextActions: [
          nextAction(
            insightsTool,
            {
              action: "unsnooze",
              projectId: resolveProjectId(args.projectId),
              insightId: args.insightId,
              role: args.role,
            },
            "Undo the snooze if the insight should show again before it ends"
          ),
        ],
      };
    }

    case "unsnooze":
      return insights.unsnooze({
        projectId: resolveProjectId(args.projectId),
        insightId: args.insightId,
        role: args.role,
      });

    default:
      return unknownAction("insights", (args as { action: string }).action);
  }
}
