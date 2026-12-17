import type { DailyDigest } from "../../domain/history";
import type { ProjectSnapshot } from "../../domain/insights/snapshot";
import type { InsightThresholdReport } from "../../domain/insights/thresholds";
import type { Insight, InsightRole } from "../../domain/insights/types";
import type { StalePolicy } from "../../domain/policy";

/** The only thing briefs need from the snapshot reader (`ProjectSnapshotService` satisfies it). */
export interface SnapshotSource {
  take(projectId: string): Promise<ProjectSnapshot>;
}

export interface BriefServiceOptions {
  snapshots: SnapshotSource;
  /** Stale threshold policy (30 min default, per-role override). Read per call so edits apply at once. */
  stalePolicy?: () => Promise<StalePolicy> | StalePolicy;
  /** Hours a submission may wait for a verdict (team policy `insights.thresholds.reviewQueueHours`). Read per call. */
  reviewSlaHours?: () => Promise<number> | number;
  /** The effective insight thresholds and which of them the team overrode. Read per call. Default: the built-in defaults. */
  thresholds?: () => Promise<InsightThresholdReport> | InsightThresholdReport;
  /** The newest project status update that is not a sprint goal; absent = deltas are not computed. */
  lastStatusUpdate?: (projectId: string) => Promise<PostedStatusUpdate | undefined>;
  now?: () => Date;
  /** Reads a sprint's stored goal (a status update dated to the sprint); absent = goals are not read. */
  sprintGoal?: (sprintId: string, projectId: string) => Promise<string | undefined>;
  /** Days of closed history behind throughput and recently-shipped lists. Default 14. */
  throughputWindowDays?: number;
  history?: HistorySource;
  insights?: InsightSource;
  assignment?: AssignmentPreviewSource;
  /** Reads the milestone's release notes; absent = the notes gate is not checked. */
  releases?: ReleaseSource;
}

/** A project status update as posted, newest-first reads reduce to this. */
export interface PostedStatusUpdate {
  id: string;
  createdAt: string;
  /** `null` when it was posted without a verdict. */
  status: string | null;
  body: string;
}

/** Daily project history (`HistoryService` satisfies it). Absent: briefs say so in their caveats. */
export interface HistorySource {
  series(projectId: string, days: number): Promise<DailyDigest[]>;
}

/** Ranked insights per role (`InsightService` satisfies it); briefs read the decisions off them. */
export interface InsightSource {
  list(query: { projectId: string; role: InsightRole; limit?: number }): Promise<{
    items: Insight[];
  }>;
}

export interface AssignmentProposal {
  agentId: string;
  issueNumber: number;
  score: number;
  reason: string;
}

export interface AssignmentRebalance {
  fromAgentId: string;
  toAgentId?: string;
  issueNumber: number;
  reason: string;
}

/** A dry-run of smart assignment and workload rebalancing; it never writes. */
export interface AssignmentPreviewSource {
  preview(
    projectId: string,
    opts?: { agentIds?: string[] }
  ): Promise<{ proposals: AssignmentProposal[]; rebalance: AssignmentRebalance[] }>;
}

/** A release as the notes gate needs it. */
export interface ReleaseNotesRef {
  id: number;
  tagName: string;
  name: string;
  body: string;
  draft: boolean;
}

/** The repository's recent releases, newest first, in one read; it throws when they cannot be read. */
export interface ReleaseSource {
  recent(): Promise<ReleaseNotesRef[]>;
}

/** Resolved collaborators every brief module takes; `BriefService` builds it once from its options. */
export interface BriefDeps {
  snapshots: SnapshotSource;
  stalePolicy: () => Promise<StalePolicy> | StalePolicy;
  reviewSlaHours: () => Promise<number> | number;
  thresholds: () => Promise<InsightThresholdReport> | InsightThresholdReport;
  lastStatusUpdate: BriefServiceOptions["lastStatusUpdate"];
  clock: () => Date;
  windowDays: number;
  sprintGoal: BriefServiceOptions["sprintGoal"];
  history?: HistorySource;
  insights?: InsightSource;
  assignment?: AssignmentPreviewSource;
  releases?: ReleaseSource;
}
