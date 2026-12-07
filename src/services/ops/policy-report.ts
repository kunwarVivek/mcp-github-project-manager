import { type ActionPolicy, DEFAULT_STALE_POLICY, type StalePolicy } from "../../domain/policy";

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
    /** The auto-reclaim sweep: one threshold for every role. */
    reclaim: { enabled: boolean; afterMinutes: number };
  };
  audit: { enabled: boolean };
}

export interface PolicyReportInput {
  actionPolicy: ActionPolicy;
  reclaimEnabled: boolean;
  reclaimAfterMinutes: number;
  auditEnabled: boolean;
  /** Stale policy the insight detectors run with; defaults to the built-in one. */
  stalePolicy?: StalePolicy;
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
      insightsAndBriefs: input.stalePolicy ?? DEFAULT_STALE_POLICY,
      reclaim: { enabled: input.reclaimEnabled, afterMinutes: input.reclaimAfterMinutes },
    },
    audit: { enabled: input.auditEnabled },
  };
}
