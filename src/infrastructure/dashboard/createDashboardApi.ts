import { container } from "../../container";
import {
  A2A_ENABLED,
  AGENT_RECLAIM_ENABLED,
  AGENT_RECLAIM_INTERVAL_MS,
  AGUI_ENABLED,
  AUDIT_LOG_ENABLED,
  GITHUB_OWNER,
  GITHUB_REPO,
  getRepoAllowList,
  INSIGHT_PUSH_INTERVAL_MS,
  MCP_DENY_ACTIONS,
  MCP_HTTP_ENABLED,
  MCP_READ_ONLY,
  PROJECT_ID,
  SSE_ENABLED,
  WEBHOOK_SECRET,
} from "../../env";
import type { AuditSummaryService } from "../../services/ops/AuditSummaryService";
import { parseActionPolicy } from "../../services/ops/action-policy";
import type { SetupReadinessService } from "../../services/ops/SetupReadinessService";
import { PACKAGE_VERSION } from "../../version";
import { describeAuthFromEnv } from "../ops/createOpsServices";
import {
  getAuditLog,
  getDoctorService,
  getEventStore,
  getInsightService,
  getOpsPolicyProvider,
  getProjectScopeGuard,
} from "../tools/compound/shared/runtime";
import { getBriefService, getPMS, getSnapshotService } from "../tools/compound/shared/services";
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
      defaultProjectId: PROJECT_ID,
      version: PACKAGE_VERSION,
      features: {
        dashboard: true,
        sse: SSE_ENABLED,
        webhooks: Boolean(WEBHOOK_SECRET),
        mcpHttp: MCP_HTTP_ENABLED,
        agui: AGUI_ENABLED,
        a2a: A2A_ENABLED,
        audit: AUDIT_LOG_ENABLED,
        insightPush: INSIGHT_PUSH_INTERVAL_MS > 0 && Boolean(PROJECT_ID),
        agentReclaim: AGENT_RECLAIM_ENABLED,
      },
    },
    repoAllowList: getRepoAllowList,
    projectScope: getProjectScopeGuard,
    snapshots: getSnapshotService,
    auth: describeAuthFromEnv,
    actionPolicy: () => parseActionPolicy(MCP_READ_ONLY, MCP_DENY_ACTIONS),
    reclaimEnabled: () => AGENT_RECLAIM_ENABLED && AGENT_RECLAIM_INTERVAL_MS > 0,
    opsPolicy: getOpsPolicyProvider,
    briefs: getBriefService,
    insights: getInsightService,
    agents: getAgentQueryService,
    issues: () => getPMS().issues,
    projects: () => getPMS().projects,
    sprints: () => getPMS().sprints,
    milestones: () => getPMS().milestones,
    events: getEventStore,
    audit: getAuditLog,
    auditSummary: () => container.resolve<AuditSummaryService>("AuditSummaryService"),
    setup: () => container.resolve<SetupReadinessService>("SetupReadinessService"),
    doctor: getDoctorService,
  });
}
