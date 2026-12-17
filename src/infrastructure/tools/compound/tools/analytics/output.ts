import { z } from "zod";
import {
  AgentScorecardsSchema,
  AssignmentPlanSchema,
  BacklogHealthSchema,
  BottlenecksSchema,
  CapacitySchema,
  CriticalPathSchema,
  ExecSummarySchema,
  IssueRefSchema,
  MilestoneHealthSchema,
  PrdFunnelSchema,
  ReleaseReadinessSchema,
  SprintHealthSchema,
  SprintPlanPreviewSchema,
  StandupSchema,
  StatusUpdateDraftSchema,
  TrendsSchema,
} from "../../../../../domain/briefs";
import { NextActionSchema } from "../../../../../domain/contract";
import { SnapshotTruncationSchema } from "../../../../../domain/insights/snapshot";

/** What every brief carries (`BriefEnvelope`): when, how complete the read was, what to do next. */
const briefEnvelope = z.object({
  generatedAt: z.string(),
  projectId: z.string(),
  snapshot: z.object({
    takenAt: z.string(),
    complete: z.boolean(),
    truncation: SnapshotTruncationSchema,
    graphqlCost: z.number(),
  }),
  caveats: z.array(z.string()),
  nextActions: z.array(NextActionSchema),
});

/** A brief whose body is the domain schema's fields next to the envelope. */
const flatBrief = <T extends z.ZodRawShape>(body: z.ZodObject<T>) =>
  briefEnvelope.extend(body.shape);

export const milestoneHealthOutput = briefEnvelope.extend({
  milestones: z.array(MilestoneHealthSchema.extend({ nextActions: z.array(NextActionSchema) })),
  windowDays: z.number(),
});

export const sprintHealthOutput = briefEnvelope.extend({ health: SprintHealthSchema });

export const releaseReadinessOutput = briefEnvelope.extend({ readiness: ReleaseReadinessSchema });

const statusDelta = z.object({
  since: z.object({ postedAt: z.string(), status: z.string().nullable() }),
  statusChange: z.object({ from: z.string(), to: z.string() }).optional(),
  shipped: z.array(IssueRefSchema),
  shippedTotal: z.number().int(),
  newRisks: z.array(z.string()),
  resolvedRisks: z.array(z.string()),
  slipped: z.array(z.object({ title: z.string(), dueOn: z.string(), daysOverdue: z.number() })),
});

/**
 * `status_draft` drops the component list and the body from the brief (`compactStatusDraft`);
 * `delta` (what changed since the last posted update) stays, absent before a first update.
 */
export const statusDraftOutput = briefEnvelope.extend({
  draft: StatusUpdateDraftSchema.omit({ body: true }),
  delta: statusDelta.optional(),
  housekeeping: z
    .object({ count: z.number(), numbers: z.array(z.number()), note: z.string() })
    .optional(),
});

export const sprintPlanPreviewOutput = briefEnvelope.extend({
  sprint: z.object({ id: z.string(), title: z.string() }).optional(),
  plan: SprintPlanPreviewSchema,
  exclusions: z.array(z.object({ ref: z.string(), reason: z.string() })),
  notReady: z.object({ blocked: z.number(), claimed: z.number(), inReview: z.number() }),
  unestimated: z.array(z.string()),
});

export const execSummaryOutput = flatBrief(ExecSummarySchema);
export const standupOutput = flatBrief(StandupSchema);
export const capacityOutput = flatBrief(CapacitySchema);
export const assignmentPlanOutput = flatBrief(AssignmentPlanSchema);
export const agentScorecardsOutput = flatBrief(AgentScorecardsSchema);
export const trendsOutput = flatBrief(TrendsSchema);
export const backlogHealthOutput = flatBrief(BacklogHealthSchema);
export const prdFunnelOutput = flatBrief(PrdFunnelSchema);
export const criticalPathOutput = flatBrief(CriticalPathSchema);
export const bottlenecksOutput = flatBrief(BottlenecksSchema);

export const inflightEtasOutput = briefEnvelope.extend({
  basis: z
    .object({
      sampleSize: z.number().int(),
      windowDays: z.number(),
      p50Hours: z.number(),
      p85Hours: z.number(),
    })
    .optional(),
  items: z.array(
    z.object({
      task: IssueRefSchema,
      pace: z.enum(["on_pace", "past_typical", "past_slow_tail", "blocked", "unknown"]),
      startedAt: z.string(),
      spentHours: z.number(),
      expectedAt: z.string().optional(),
      slowTailAt: z.string().optional(),
    })
  ),
  total: z.number().int(),
  agents: z.array(
    z.object({
      agentId: z.string(),
      items: z.number().int(),
      pastTypical: z.number().int(),
      firstDoneAt: z.string().optional(),
      allDoneAt: z.string().optional(),
    })
  ),
});

export const policyVsActualOutput = briefEnvelope.extend({
  rows: z.array(
    z.object({
      key: z.enum([
        "wip_limit",
        "stale_agent",
        "review_sla",
        "stalled_item",
        "claim_without_progress",
        "rejection_loop",
        "pr_stale",
      ]),
      label: z.string(),
      unit: z.enum(["items", "minutes", "hours", "days", "rejections"]),
      limit: z.number(),
      actual: z.number().optional(),
      breaches: z.number().int(),
      status: z.enum(["breached", "within", "idle"]),
      overridden: z.boolean(),
      offenders: z.array(
        z.object({ subject: z.string(), value: z.number(), ref: IssueRefSchema.optional() })
      ),
    })
  ),
  breached: z.number().int(),
});

// ---- AnalyticsService reports (`domain/analytics-types.ts`) -----------------------------------

/** Fields every analytics report carries (`AnalyticsResultBase`). */
const analyticsBase = z.object({
  projectId: z.string(),
  generatedAt: z.string(),
  itemCount: z.number().int(),
  truncated: z.boolean(),
  snapshot: z.object({ takenAt: z.string(), complete: z.boolean() }),
  verdict: z.string(),
  caveats: z.array(z.string()),
  nextActions: z.array(NextActionSchema),
});

const unit = z.enum(["points", "items"]);

export const sprintVelocityOutput = analyticsBase.extend({
  unit,
  iterations: z.array(
    z.object({
      iterationId: z.string(),
      title: z.string(),
      startDate: z.string(),
      endDate: z.string(),
      inProgress: z.boolean(),
      committedItems: z.number(),
      completedItems: z.number(),
      committedPoints: z.number(),
      completedPoints: z.number(),
    })
  ),
  averageCompleted: z.number().nullable(),
});

export const sprintBurndownOutput = analyticsBase.extend({
  unit,
  iteration: z
    .object({ id: z.string(), title: z.string(), startDate: z.string(), endDate: z.string() })
    .nullable(),
  /** Scope today (the last day that has started); the ideal line burns down the starting scope. */
  totalScope: z.number(),
  /** Work that entered the sprint after it started, in `unit`. */
  scopeAdded: z.number(),
  days: z.array(
    z.object({ date: z.string(), remaining: z.number().nullable(), ideal: z.number() })
  ),
});

export const cycleTimeOutput = analyticsBase.extend({
  sinceDays: z.number().int(),
  count: z.number().int(),
  meanDays: z.number().nullable(),
  medianDays: z.number().nullable(),
  p90Days: z.number().nullable(),
  minDays: z.number().nullable(),
  maxDays: z.number().nullable(),
});

export const throughputOutput = analyticsBase.extend({
  sinceDays: z.number().int(),
  bucket: z.enum(["day", "week", "month"]),
  buckets: z.array(
    z.object({ bucketStart: z.string(), closedItems: z.number(), closedPoints: z.number() })
  ),
  totalClosed: z.number(),
});

export const projectSummaryOutput = analyticsBase.extend({
  openItems: z.number(),
  closedItems: z.number(),
  byType: z.record(z.string(), z.number()),
  byStatus: z.record(z.string(), z.number()),
  byField: z.record(z.string(), z.record(z.string(), z.number())),
  totalPoints: z.number().nullable(),
  completedPoints: z.number().nullable(),
  overdueMilestones: z.array(
    z.object({ title: z.string(), dueOn: z.string(), openItems: z.number() })
  ),
});
