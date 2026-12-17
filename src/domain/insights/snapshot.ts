import { z } from "zod";
import { RepoRefSchema } from "../repo-ref";

const isoDate = z.iso.datetime({ offset: true });

/** Why a collection is incomplete: a hard cap was hit, never a silent partial read. */
export const SnapshotTruncationSchema = z.object({
  items: z.boolean().default(false),
  pullRequests: z.boolean().default(false),
  milestones: z.boolean().default(false),
  /** The rework scan hit its budget: some in-review items keep a lower-bound rejection count. */
  rework: z.boolean().optional(),
  /** Reasons, e.g. "items capped at 2000 of 2310". Empty when nothing was truncated. */
  notes: z.array(z.string()).default([]),
});
export type SnapshotTruncation = z.infer<typeof SnapshotTruncationSchema>;

export const SnapshotMetaSchema = z.object({
  projectId: z.string().min(1),
  title: z.string(),
  repo: RepoRefSchema,
  takenAt: isoDate,
  /** GraphQL points consumed by this read (sum of `rateLimit.cost` per page). */
  graphqlCost: z.number().nonnegative(),
  /** `rateLimit.remaining` after the last page; undefined if GitHub reported none. */
  rateLimitRemaining: z.number().int().nonnegative().optional(),
  rateLimitLimit: z.number().int().positive().optional(),
  rateLimitResetAt: isoDate.optional(),
  pages: z.number().int().nonnegative(),
  truncation: SnapshotTruncationSchema,
  /** Total counts as GitHub reports them, to compare against the loaded arrays. */
  totals: z.object({
    items: z.number().int().nonnegative(),
    pullRequests: z.number().int().nonnegative(),
    milestones: z.number().int().nonnegative(),
  }),
});
export type SnapshotMeta = z.infer<typeof SnapshotMetaSchema>;

export const SnapshotLabelSchema = z.string();

export const SnapshotBlockerSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(["open", "closed"]),
});
export type SnapshotBlocker = z.infer<typeof SnapshotBlockerSchema>;

export const SnapshotSprintRefSchema = z.object({
  iterationId: z.string(),
  title: z.string(),
  startDate: z.string(),
  durationDays: z.number().int().positive(),
});
export type SnapshotSprintRef = z.infer<typeof SnapshotSprintRefSchema>;

export const SnapshotItemSchema = z.object({
  /** Project item node id. */
  itemId: z.string(),
  /** Issue number; items that are draft issues or PRs have no issue number and are skipped by the repository. */
  number: z.number().int().positive(),
  nodeId: z.string(),
  /** `owner/name` of the repository the issue lives in (board items may come from any allow-listed repository); absent on older snapshots. */
  repository: z.string().optional(),
  title: z.string(),
  url: z.string(),
  state: z.enum(["open", "closed"]),
  labels: z.array(SnapshotLabelSchema).default([]),
  assignees: z.array(z.string()).default([]),
  milestoneNumber: z.number().int().positive().optional(),
  createdAt: isoDate,
  updatedAt: isoDate,
  closedAt: isoDate.optional(),
  /** Board "Status" field value (e.g. "Todo", "In Progress", "Done"). */
  status: z.string().optional(),
  priority: z.string().optional(),
  estimate: z.number().optional(),
  points: z.number().optional(),
  /** Every single-select / number / text field value by field name (string-rendered). */
  fields: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
  sprint: SnapshotSprintRefSchema.optional(),
  /** Agent claim fields written by checkout (agent custom fields). */
  claimedBy: z.string().optional(),
  claimedAt: isoDate.optional(),
  /**
   * When an agent first started work on the item (`agent_started_at`, written by the first work
   * claim and never cleared). Unlike `claimedAt` it survives hand-over and approval, so it is
   * the start of claim-to-close measures; absent on items claimed before the field existed.
   */
  startedAt: isoDate.optional(),
  heartbeat: isoDate.optional(),
  /** When the item last entered its current status (`Status Entered At` project field); absent before the field was written. */
  statusEnteredAt: isoDate.optional(),
  /** Raw `agent_status` option (unclaimed | in_progress | review | blocked | completed). */
  agentStatus: z.string().optional(),
  /** `awaiting_review` while agent_status is `review`; absent otherwise. */
  reviewState: z.string().optional(),
  /**
   * When the work was handed over for review (the submission stamps the board's claimed-at field).
   * Unlike `updatedAt` a comment does not move it. Absent for items not awaiting review, review
   * claimed by a reviewer, and submissions that predate the stamp: fall back to `updatedAt`.
   */
  reviewRequestedAt: isoDate.optional(),
  /** Rejection markers counted on the item's comments; see `rejectionsPartial`. */
  rejectionCount: z.number().int().nonnegative().default(0),
  /** True when `rejectionCount` only covers the snapshot's 10-comment window of a longer thread (a lower bound); absent = the whole thread was counted. */
  rejectionsPartial: z.boolean().optional(),
  /**
   * Closed items only: the agent named by the newest hand-over comment in the 10-comment window
   * (`deliveringAgent`). Handing work over clears the claim and approving it clears the agent's
   * current task, so this is the record that still says who delivered. Absent when no comment in
   * the window names one, or the newest verdict sent the work back.
   */
  deliveredBy: z.string().optional(),
  /** Native issue dependencies (`blockedBy`), with the blocker's own open/closed state. */
  blockedBy: z.array(SnapshotBlockerSchema).default([]),
  parentNumber: z.number().int().positive().optional(),
  /** Native issue type name (Epic, Task, ...), when the issue has one. */
  issueType: z.string().optional(),
});
export type SnapshotItem = z.infer<typeof SnapshotItemSchema>;

/** When the work started waiting for a reviewer: the hand-over, else the last update (which a comment also moves). */
export function reviewWaitingSince(item: SnapshotItem): string {
  return item.reviewRequestedAt ?? item.updatedAt;
}

export const SnapshotMilestoneSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  dueOn: isoDate.optional(),
  state: z.enum(["open", "closed"]),
  openIssues: z.number().int().nonnegative(),
  closedIssues: z.number().int().nonnegative(),
});
export type SnapshotMilestone = z.infer<typeof SnapshotMilestoneSchema>;

export const SnapshotIterationSchema = z.object({
  id: z.string(),
  title: z.string(),
  startDate: z.string(),
  durationDays: z.number().int().positive(),
  /** True when the iteration comes from the field's completed list or ended before takenAt. */
  done: z.boolean(),
});
export type SnapshotIteration = z.infer<typeof SnapshotIterationSchema>;

export const SnapshotCiStateSchema = z.enum([
  "success",
  "failure",
  "error",
  "pending",
  "expected",
  "none",
]);
export type SnapshotCiState = z.infer<typeof SnapshotCiStateSchema>;

export const SnapshotPullRequestSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
  state: z.enum(["open", "closed", "merged"]),
  isDraft: z.boolean(),
  author: z.string().optional(),
  createdAt: isoDate,
  updatedAt: isoDate,
  reviewDecision: z.enum(["approved", "changes_requested", "review_required", "none"]),
  /** Rollup of the head commit's status checks; `none` when no checks ran. */
  ciState: SnapshotCiStateSchema,
  linkedIssueNumbers: z.array(z.number().int().positive()).default([]),
});
export type SnapshotPullRequest = z.infer<typeof SnapshotPullRequestSchema>;

export const SnapshotAgentSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string().optional(),
  status: z.string(),
  currentTaskId: z.string().optional(),
  lastHeartbeat: isoDate.optional(),
  /** Registration time: the sign of life of an agent that never heartbeated. */
  registeredAt: isoDate.optional(),
  /** Lives outside this server (Copilot): never judged by heartbeat silence. */
  external: z.boolean().optional(),
  parentId: z.string().optional(),
  budget: z
    .object({
      used: z.number().nonnegative(),
      total: z.number().nonnegative(),
      /** Whether reaching `total` stops the agent (default true). */
      hardStop: z.boolean().optional(),
      warningFraction: z.number().min(0).max(1).optional(),
      /** Start of the current budget window: the last period reset; absent before any reset. */
      lastResetAt: isoDate.optional(),
      /** Agent whose budget this agent draws on (root ancestor). */
      ownerId: z.string().optional(),
    })
    .optional(),
});
export type SnapshotAgent = z.infer<typeof SnapshotAgentSchema>;

/** Registry-vs-board claim drift inputs: who each side says holds each claimed issue. */
export const SnapshotClaimDriftInputSchema = z.object({
  /** Registry: agent id -> currentTaskId (issue number string). */
  registryClaims: z.array(z.object({ agentId: z.string(), taskId: z.string() })).default([]),
  /** Board: issue number -> claimedBy, for items with a claim. */
  boardClaims: z
    .array(z.object({ number: z.number().int().positive(), claimedBy: z.string() }))
    .default([]),
});
export type SnapshotClaimDriftInput = z.infer<typeof SnapshotClaimDriftInputSchema>;

export const SnapshotPlatformSchema = z.object({
  /** Budget debits that failed to persist and wait for the next checkout; undefined when the ledger is unreachable. */
  unpaidDebitCount: z.number().int().nonnegative().optional(),
  /** The parked debits, one row per spending agent: who spent, whose budget owes it, how much. */
  unpaidDebits: z
    .array(
      z.object({
        agentId: z.string().min(1),
        budgetOwnerId: z.string().min(1).optional(),
        tokens: z.number().nonnegative(),
      })
    )
    .optional(),
  claimDrift: SnapshotClaimDriftInputSchema,
  /** Registry could not be read: agents is empty because of this, not because there are none. */
  registryError: z.string().optional(),
});
export type SnapshotPlatform = z.infer<typeof SnapshotPlatformSchema>;

/** An open `prd` issue and whether work was broken out of it (sub-issues). */
export const SnapshotPrdSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
  createdAt: isoDate,
  /** Sub-issues GitHub reports under the PRD issue. */
  subIssueCount: z.number().int().nonnegative().default(0),
  /** Other issues whose body says "Part of PRD #N" (what `materialize_tasks` stamps), read when there are no sub-issues. */
  referencingIssueCount: z.number().int().nonnegative().default(0),
});
export type SnapshotPrd = z.infer<typeof SnapshotPrdSchema>;

/** One bounded read of everything the insight detectors and briefs consume. */
export const ProjectSnapshotSchema = z.object({
  meta: SnapshotMetaSchema,
  items: z.array(SnapshotItemSchema),
  milestones: z.array(SnapshotMilestoneSchema),
  iterations: z.array(SnapshotIterationSchema),
  pullRequests: z.array(SnapshotPullRequestSchema),
  agents: z.array(SnapshotAgentSchema),
  platform: SnapshotPlatformSchema,
  /** Open `prd` issues of the repository; absent when the read was not attempted or failed. */
  prds: z.array(SnapshotPrdSchema).optional(),
});
export type ProjectSnapshot = z.infer<typeof ProjectSnapshotSchema>;
