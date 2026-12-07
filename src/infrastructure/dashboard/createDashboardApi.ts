import {
  A2A_ENABLED,
  AGENT_RECLAIM_ENABLED,
  AGUI_ENABLED,
  AUDIT_LOG_ENABLED,
  GITHUB_OWNER,
  GITHUB_REPO,
  INSIGHT_PROJECT_ID,
  INSIGHT_PUSH_INTERVAL_MS,
  MCP_HTTP_ENABLED,
  SSE_ENABLED,
  WEBHOOK_SECRET,
} from "../../env";
import { PACKAGE_VERSION } from "../../version";
import {
  getAuditLog,
  getDoctorService,
  getEventStore,
  getInsightService,
  getOpsPolicyProvider,
} from "../tools/compound/shared/runtime";
import { getBriefService, getPMS } from "../tools/compound/shared/services";
import { getAgentQueryService } from "../tools/shared-services";
import { DashboardApi } from "./DashboardApi";

/**
 * The dashboard read model on the same memoized services the MCP tools use, so a
 * dashboard read shares the snapshot memo, the rate-limit budget and the audit
 * queue with tool calls instead of duplicating them.
 */
export function createDashboardApi(): DashboardApi {
  return new DashboardApi({
    config: {
      owner: GITHUB_OWNER,
      repo: GITHUB_REPO,
      defaultProjectId: INSIGHT_PROJECT_ID,
      version: PACKAGE_VERSION,
      features: {
        dashboard: true,
        sse: SSE_ENABLED,
        webhooks: Boolean(WEBHOOK_SECRET),
        mcpHttp: MCP_HTTP_ENABLED,
        agui: AGUI_ENABLED,
        a2a: A2A_ENABLED,
        audit: AUDIT_LOG_ENABLED,
        insightPush: INSIGHT_PUSH_INTERVAL_MS > 0 && Boolean(INSIGHT_PROJECT_ID),
        agentReclaim: AGENT_RECLAIM_ENABLED,
      },
    },
    briefs: getBriefService,
    insights: getInsightService,
    opsPolicy: getOpsPolicyProvider,
    agents: getAgentQueryService,
    sprints: () => getPMS().sprints,
    milestones: () => getPMS().milestones,
    events: getEventStore,
    audit: getAuditLog,
    doctor: getDoctorService,
  });
}
