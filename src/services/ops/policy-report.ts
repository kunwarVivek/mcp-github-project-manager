import {
  describeInsightThresholds,
  type InsightThresholdReport,
} from "../../domain/insights/thresholds";
import type {
  ActionPolicy,
  InsightsPolicy,
  OpsPolicyDocument,
  StalePolicy,
  WorkLoopPolicy,
} from "../../domain/policy";

/** What the server is currently allowed to do and when it treats an agent as stale. */
export interface PolicyReport {
  /** `readOnly` refuses every write and destructive action; `deny` refuses named actions. */
  actions: {
    readOnly: boolean;
    /** `tool.action` / `tool.*` entries, as configured. */
    deny: readonly string[];
    /** Where it is set: changing it needs a server restart. */
    source: "MCP_READ_ONLY / MCP_DENY_ACTIONS";
  };
  /** Staleness thresholds in minutes, per consumer, because they are configured separately. */
  stale: {
    /** Insight detectors and briefs: the default plus per-role overrides. */
    insightsAndBriefs: StalePolicy;
    /** The auto-reclaim sweep: the team policy's default (per-role overrides apply). */
    reclaim: { enabled: boolean; afterMinutes: number };
  };
  /** Team process policy: stored on the registry branch, changed with `system.update_policy`. */
  team: {
    source: "ops/policy.json on the agent-registry branch";
    /** When the stored document last changed; the defaults' creation time when none is stored. */
    updatedAt: string;
    workLoop: WorkLoopPolicy;
    insights: InsightsPolicy;
    /** The thresholds the detectors and review SLA run on: defaults plus the overrides in `insights.thresholds`. */
    insightThresholds: InsightThresholdReport;
  };
  audit: { enabled: boolean };
}

export interface PolicyReportInput {
  actionPolicy: ActionPolicy;
  reclaimEnabled: boolean;
  auditEnabled: boolean;
  /** The stored team policy (stale thresholds, work-loop gates). */
  opsPolicy: OpsPolicyDocument;
}

/** The effective permission and staleness policy, built from the same values the server enforces. */
export function describePolicy(input: PolicyReportInput): PolicyReport {
  return {
    actions: {
      readOnly: input.actionPolicy.readOnly,
      deny: [...input.actionPolicy.deny],
      source: "MCP_READ_ONLY / MCP_DENY_ACTIONS",
    },
    stale: {
      insightsAndBriefs: input.opsPolicy.stale,
      reclaim: {
        enabled: input.reclaimEnabled,
        afterMinutes: input.opsPolicy.stale.defaultMinutes,
      },
    },
    team: {
      source: "ops/policy.json on the agent-registry branch",
      updatedAt: input.opsPolicy.updatedAt,
      workLoop: input.opsPolicy.workLoop,
      insights: input.opsPolicy.insights,
      insightThresholds: describeInsightThresholds(input.opsPolicy.insights.thresholds),
    },
    audit: { enabled: input.auditEnabled },
  };
}
