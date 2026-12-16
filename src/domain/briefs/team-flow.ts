import type { IssueRef } from "./common";
import type { BriefEnvelope } from "./types";

/** How an in-flight item stands against the typical cycle time of recently closed work. */
export type EtaPace =
  /** Still inside the typical (p50) cycle time. */
  | "on_pace"
  /** Past the typical time, inside the slow tail (p85). */
  | "past_typical"
  /** Past the slow tail: no honest estimate. */
  | "past_slow_tail"
  /** Waiting on something else; the clock is not the problem. */
  | "blocked"
  /** Too few closed items to judge against. */
  | "unknown";

/** One in-flight item with its expected finish. Times are ISO instants; hours are whole-number rounded to 0.1. */
export interface InflightEta {
  task: IssueRef;
  pace: EtaPace;
  startedAt: string;
  spentHours: number;
  /** Best estimate of when it lands: the p50 finish while it is ahead, else the p85 finish. Absent past the tail, when blocked, or without a basis. */
  expectedAt?: string;
  /** When the slow tail (p85) would finish it; may lie in the past. Absent without a basis. */
  slowTailAt?: string;
}

/** One agent's in-flight work rolled up. */
export interface AgentEta {
  agentId: string;
  items: number;
  pastTypical: number;
  /** The soonest and the latest expected finish over its items that have one. */
  firstDoneAt?: string;
  allDoneAt?: string;
}

/** Cycle times (claim to close) the estimates stand on. */
export interface EtaBasis {
  sampleSize: number;
  windowDays: number;
  p50Hours: number;
  p85Hours: number;
}

export interface InflightEtasBrief extends BriefEnvelope {
  /** Absent when too few items closed in the window to estimate from. */
  basis?: EtaBasis;
  /** Longest-running first, capped; `total` counts all. */
  items: InflightEta[];
  total: number;
  agents: AgentEta[];
}

export type PolicyRowKey =
  | "wip_limit"
  | "stale_agent"
  | "review_sla"
  | "stalled_item"
  | "claim_without_progress"
  | "rejection_loop"
  | "pr_stale";

export type PolicyUnit = "items" | "minutes" | "hours" | "days" | "rejections";

export interface PolicyOffender {
  /** An agent id, or a task reference. */
  subject: string;
  value: number;
  ref?: IssueRef;
}

/** One team limit against the worst figure measured for it right now. */
export interface PolicyActualRow {
  key: PolicyRowKey;
  label: string;
  unit: PolicyUnit;
  limit: number;
  /** The worst measured value; absent when there is nothing to measure. */
  actual?: number;
  /** How many agents or items are over the limit. */
  breaches: number;
  /** `idle` = nothing to measure (e.g. nothing in review), which is not the same as within the limit. */
  status: "breached" | "within" | "idle";
  /** The team policy changed this limit from its default. */
  overridden: boolean;
  /** The worst offenders, at most 3. */
  offenders: PolicyOffender[];
}

export interface PolicyVsActualBrief extends BriefEnvelope {
  rows: PolicyActualRow[];
  /** Rows with status `breached`. */
  breached: number;
}
