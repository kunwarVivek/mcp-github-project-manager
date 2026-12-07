import { ValidationError } from "../../../../../domain/errors";
import type { Insight } from "../../../../../domain/insights/types";
import { INSIGHT_PROJECT_ID } from "../../../../../env";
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
});

/** The project to analyse: the explicit one, else the server's configured one. */
function resolveProjectId(requested: string | undefined): string {
  const projectId = requested ?? (INSIGHT_PROJECT_ID || undefined);
  if (!projectId) {
    throw new ValidationError(
      "projectId is required: pass the GitHub Project node id, or set INSIGHT_PROJECT_ID on the server."
    );
  }
  return projectId;
}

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
            { action: "unsnooze", insightId: args.insightId, role: args.role },
            "Undo the snooze if the insight should show again before it ends"
          ),
        ],
      };
    }

    case "unsnooze":
      return insights.unsnooze({ insightId: args.insightId, role: args.role });

    default:
      return unknownAction("insights", (args as { action: string }).action);
  }
}
