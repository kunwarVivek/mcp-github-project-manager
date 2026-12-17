import { failedOutcome, okOutcome } from "../../../../../domain/contract";
import { INSIGHT_THRESHOLD_KEYS } from "../../../../../domain/insights/thresholds";
import { type OpsPolicyDocument, OpsPolicyPatchSchema } from "../../../../../domain/policy";
import {
  AGENT_RECLAIM_ENABLED,
  AGENT_RECLAIM_INTERVAL_MS,
  AUDIT_LOG_ENABLED,
  MCP_DENY_ACTIONS,
  MCP_READ_ONLY,
} from "../../../../../env";
import { parseActionPolicy } from "../../../../../services/ops/action-policy";
import { describePolicy } from "../../../../../services/ops/policy-report";
import type { MutationAuditRecord } from "../../../../observability/MutationAuditLog";
import { executeHealthCheck } from "../../../health-tools";
import { projectList } from "../../shared/contract";
import { unknownAction } from "../../shared/errors";
import {
  getAuditLog,
  getAuditSummaryService,
  getOpsPolicyProvider,
  getSetupReadinessService,
} from "../../shared/runtime";
import type { SystemArgs } from "./schema";

const toAuditSummary = ({
  ts,
  actor,
  tool,
  action,
  target,
  outcome,
  durationMs,
  error,
}: MutationAuditRecord) => ({
  ts,
  actor,
  tool,
  action,
  target,
  outcome,
  durationMs,
  ...(error === undefined ? {} : { error }),
});

/** The server's operator settings (env) with the stored team policy. */
function effectivePolicy(team: OpsPolicyDocument) {
  return describePolicy({
    actionPolicy: parseActionPolicy(MCP_READ_ONLY, MCP_DENY_ACTIONS),
    reclaimEnabled: AGENT_RECLAIM_ENABLED && AGENT_RECLAIM_INTERVAL_MS > 0,
    auditEnabled: AUDIT_LOG_ENABLED,
    opsPolicy: team,
  });
}

export async function executeSystem(args: SystemArgs): Promise<unknown> {
  switch (args.action) {
    case "health_check":
      return executeHealthCheck();

    case "doctor":
      return getSetupReadinessService().run({ projectId: args.projectId });

    case "audit_query": {
      const audit = getAuditLog();
      if (!audit.enabled) {
        throw new Error(
          "The mutation audit log is disabled, so there is nothing to query. Set AUDIT_LOG_ENABLED=true (the default) and restart the server."
        );
      }
      const page = await audit.queryPage({
        actor: args.actor,
        tool: args.tool,
        action: args.toolAction,
        outcome: args.outcome,
        since: args.since,
        until: args.until,
        limit: args.limit,
        cursor: args.cursor,
      });
      return projectList(page, args.view, toAuditSummary);
    }

    case "setup_readiness":
      return getSetupReadinessService().evaluate({ projectId: args.projectId });

    case "audit_summary": {
      if (!getAuditLog().enabled) {
        throw new Error(
          "The mutation audit log is disabled, so there is nothing to summarize. Set AUDIT_LOG_ENABLED=true (the default) and restart the server."
        );
      }
      return getAuditSummaryService().summarize({
        since: args.since,
        until: args.until,
        limit: args.limit,
      });
    }

    case "policy":
      return effectivePolicy(await getOpsPolicyProvider().get());

    case "update_policy": {
      const patch = OpsPolicyPatchSchema.safeParse({
        ...(args.stale === undefined ? {} : { stale: args.stale }),
        ...(args.workLoop === undefined ? {} : { workLoop: args.workLoop }),
        ...(args.insights === undefined ? {} : { insights: args.insights }),
      });
      if (!patch.success) {
        const details = patch.error.issues
          .map((i) => `${i.path.join(".") || "policy"}: ${i.message}`)
          .join("; ");
        return failedOutcome("POLICY_INVALID", {
          state: {
            message: `update_policy refused, nothing was changed: ${details}`,
            hint: `Pass at least one of stale, workLoop, insights with valid values; insights.thresholds keys: ${INSIGHT_THRESHOLD_KEYS.join(", ")}. system policy shows the current ones.`,
          },
        });
      }
      return okOutcome(effectivePolicy(await getOpsPolicyProvider().update(patch.data)));
    }

    default:
      return unknownAction("system", (args as { action: string }).action);
  }
}
