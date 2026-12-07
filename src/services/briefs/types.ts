import type {
  FleetBudget,
  MilestoneHealth,
  ReleaseReadiness,
  SprintHealth,
  SprintPlanPreview,
  StatusUpdateDraft,
  SwarmAttention,
} from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import type { ProjectSnapshot, SnapshotTruncation } from "../../domain/insights/snapshot";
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
  /** Days of closed history behind throughput and recently-shipped lists. Default 14. */
  throughputWindowDays?: number;
}

/**
 * What every brief carries: when it was made, how complete the underlying read
 * was, and what to do next. `complete:false` means a hard cap cut a collection;
 * the verdict is then a lower bound and `caveats` says which part is missing.
 */
export interface BriefEnvelope {
  generatedAt: string;
  projectId: string;
  snapshot: {
    takenAt: string;
    complete: boolean;
    truncation: SnapshotTruncation;
    graphqlCost: number;
  };
  caveats: string[];
  nextActions: NextAction[];
}

export interface MilestoneHealthBrief extends BriefEnvelope {
  /** One entry per judged milestone, worst first. */
  milestones: Array<MilestoneHealth & { nextActions: NextAction[] }>;
  /** Days of closed history the throughput was measured over. */
  windowDays: number;
}

export interface SprintHealthBrief extends BriefEnvelope {
  health: SprintHealth;
}

export interface ReleaseReadinessBrief extends BriefEnvelope {
  readiness: ReleaseReadiness;
}

export interface StatusUpdateDraftBrief extends BriefEnvelope {
  draft: StatusUpdateDraft;
  /** The component verdicts the suggested status was derived from. */
  components: Array<{ subject: string; verdict: string; rationale: string }>;
}

export interface PlanExclusion {
  ref: string;
  reason: string;
}

export interface SprintPlanPreviewBrief extends BriefEnvelope {
  sprint?: { id: string; title: string };
  plan: SprintPlanPreview;
  /** Ranked ready work that did not make the plan, with the reason. */
  exclusions: PlanExclusion[];
  /** Ready-work candidates dropped before ranking, by reason. */
  notReady: { blocked: number; claimed: number; inReview: number };
  /** Items sized 1 because they carry no estimate/points. */
  unestimated: string[];
}

export interface SwarmAttentionBrief extends BriefEnvelope {
  swarm: SwarmAttention;
  /** Present when the registry could not be read; `swarm` is then empty, not "no agents". */
  registryError?: string;
}

export interface FleetBudgetBrief extends BriefEnvelope {
  fleet: FleetBudget;
}
