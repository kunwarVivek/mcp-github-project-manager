import type { ProjectSnapshot } from "../../domain/insights/snapshot";
import type { StalePolicy } from "../../domain/policy";

/** The only thing briefs need from the snapshot reader (`ProjectSnapshotService` satisfies it). */
export interface SnapshotSource {
  take(projectId: string): Promise<ProjectSnapshot>;
}

export interface BriefServiceOptions {
  snapshots: SnapshotSource;
  /** Stale threshold policy (30 min default, per-role override). Read per call so edits apply at once. */
  stalePolicy?: () => Promise<StalePolicy> | StalePolicy;
  now?: () => Date;
  /** Reads a sprint's stored goal (a status update dated to the sprint); absent = goals are not read. */
  sprintGoal?: (sprintId: string, projectId: string) => Promise<string | undefined>;
  /** Days of closed history behind throughput and recently-shipped lists. Default 14. */
  throughputWindowDays?: number;
}
