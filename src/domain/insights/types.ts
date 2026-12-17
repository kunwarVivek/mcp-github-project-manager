import { z } from "zod";
import { NextActionSchema } from "../contract/actions";
import { PageInfoSchema } from "../contract/list-result";

export const InsightRoleSchema = z.enum(["exec", "pm", "em", "orchestrator", "worker", "reviewer"]);
export type InsightRole = z.infer<typeof InsightRoleSchema>;

export const InsightFamilySchema = z.enum([
  "delivery_risk",
  "flow_blockers",
  "agent_health",
  "review_quality",
  "platform",
  "backlog",
]);
export type InsightFamily = z.infer<typeof InsightFamilySchema>;

/** Closed set: adding a type means adding a detector, a family and a test. */
export const INSIGHT_FAMILY_BY_TYPE = {
  milestone_at_risk: "delivery_risk",
  sprint_off_track: "delivery_risk",
  throughput_drop: "delivery_risk",
  cycle_time_outlier: "delivery_risk",
  wip_overload: "delivery_risk",
  blocked_chain: "flow_blockers",
  stalled_item: "flow_blockers",
  unowned_ready_work: "flow_blockers",
  prd_unplanned: "flow_blockers",
  dependency_cycle: "flow_blockers",
  agent_stale: "agent_health",
  claim_without_progress: "agent_health",
  budget_burn_risk: "agent_health",
  budget_exhausted: "agent_health",
  agent_blocked: "agent_health",
  review_pending: "review_quality",
  review_queue_aging: "review_quality",
  review_submitter_silent: "review_quality",
  pr_merged_unsettled: "review_quality",
  pr_ci_red: "review_quality",
  pr_stale: "review_quality",
  work_product_failing: "review_quality",
  rejection_loop: "review_quality",
  rate_limit_pressure: "platform",
  registry_drift: "platform",
  unpaid_debit_pending: "platform",
  agent_stale_soon: "agent_health",
  claim_at_risk: "agent_health",
  review_sla_forecast: "review_quality",
  release_unlikely: "delivery_risk",
  scope_creep: "delivery_risk",
  single_point_of_failure: "agent_health",
  backlog_unprioritized: "backlog",
  backlog_unestimated: "backlog",
  backlog_stale: "backlog",
  backlog_orphaned: "backlog",
} as const satisfies Record<string, InsightFamily>;

export const INSIGHT_TYPES = Object.keys(INSIGHT_FAMILY_BY_TYPE) as [
  keyof typeof INSIGHT_FAMILY_BY_TYPE,
  ...(keyof typeof INSIGHT_FAMILY_BY_TYPE)[],
];
export const InsightTypeSchema = z.enum(INSIGHT_TYPES);
export type InsightType = z.infer<typeof InsightTypeSchema>;

export function familyOf(type: InsightType): InsightFamily {
  return INSIGHT_FAMILY_BY_TYPE[type];
}

export const InsightSeveritySchema = z.enum(["critical", "high", "medium", "low"]);
export type InsightSeverity = z.infer<typeof InsightSeveritySchema>;

export const InsightSubjectSchema = z.object({
  kind: z.enum(["issue", "pr", "agent", "milestone", "sprint", "project", "repo"]),
  /** Stable reference: `#12`, `owner/repo#12`, agent id, milestone number, … */
  ref: z.string().min(1),
  title: z.string().optional(),
  url: z.string().optional(),
});
export type InsightSubject = z.infer<typeof InsightSubjectSchema>;

/** Machine-readable reason: what was measured, against which threshold. */
export const InsightEvidenceSchema = z.object({
  metric: z.string().min(1),
  value: z.union([z.number(), z.string(), z.boolean()]),
  threshold: z.union([z.number(), z.string(), z.boolean()]).optional(),
  window: z.string().optional(),
});
export type InsightEvidence = z.infer<typeof InsightEvidenceSchema>;

export const InsightForecastSchema = z.object({
  breachAt: z.iso.datetime({ offset: true }).optional(),
  confidence: z.enum(["low", "medium", "high"]),
});
export type InsightForecast = z.infer<typeof InsightForecastSchema>;

export const InsightAckSchema = z.object({
  insightId: z.string().min(1),
  by: z.string().min(1),
  /**
   * The role that acknowledged. An ack hides the insight for that role only; an entry
   * without a role (state written before roles existed) still hides it for every role.
   */
  role: InsightRoleSchema.optional(),
  at: z.iso.datetime({ offset: true }),
  note: z.string().optional(),
  /** After this time the ack no longer hides the insight. Absent = never expires. */
  expiresAt: z.iso.datetime({ offset: true }).optional(),
  /** Score when acknowledged: the insight resurfaces if it worsens past this by the resurface delta. */
  scoreAtAck: z.number().min(0).max(100),
});
export type InsightAck = z.infer<typeof InsightAckSchema>;

export const InsightSnoozeSchema = z.object({
  insightId: z.string().min(1),
  by: z.string().min(1),
  /** The role that snoozed; see {@link InsightAckSchema}. Absent = hides for every role. */
  role: InsightRoleSchema.optional(),
  at: z.iso.datetime({ offset: true }),
  until: z.iso.datetime({ offset: true }),
  note: z.string().optional(),
  scoreAtSnooze: z.number().min(0).max(100),
  /** Set when the snooze was placed through a folded group row: `unsnooze` accepts that row id too. */
  groupId: z.string().min(1).optional(),
});
export type InsightSnooze = z.infer<typeof InsightSnoozeSchema>;

/** A choice an exec/pm must make: the question, each option's consequence and the call that carries it out. */
export const InsightDecisionSchema = z.object({
  question: z.string().min(1),
  options: z
    .array(
      z.object({
        label: z.string().min(1),
        consequence: z.string().min(1),
        next: NextActionSchema.optional(),
      })
    )
    .min(1),
  decideBy: z.iso.datetime({ offset: true }).optional(),
  owner: z.object({ login: z.string().min(1).optional(), role: InsightRoleSchema }).optional(),
});
export type InsightDecision = z.infer<typeof InsightDecisionSchema>;

export const InsightSchema = z
  .object({
    id: z.string().min(1),
    family: InsightFamilySchema,
    type: InsightTypeSchema,
    severity: InsightSeveritySchema,
    score: z.number().min(0).max(100),
    /** Outcome-first, <= 100 chars: "Milestone v2.1 will miss 14 Jan by ~6d". */
    headline: z.string().min(1).max(100),
    evidence: z.array(InsightEvidenceSchema).max(3),
    forecast: InsightForecastSchema.optional(),
    subject: InsightSubjectSchema,
    /** Other subjects collapsed into this insight by root-cause grouping. */
    relatedSubjects: z.array(InsightSubjectSchema).default([]),
    roles: z.array(InsightRoleSchema).min(1),
    /**
     * Set when near-identical insights of one type were collapsed into this one: how many
     * there were and the ref of every one of them, strongest first (this insight's own
     * subject first). The row's `next` is the strongest member's.
     */
    group: z
      .object({
        count: z.number().int().min(2),
        refs: z.array(z.string().min(1)),
      })
      .optional(),
    /**
     * Registered agents this insight concerns (the claim holder, the agents drawing on an
     * exhausted budget). A worker's digest is narrowed to the insights naming that worker.
     */
    agentIds: z.array(z.string().min(1)).optional(),
    /** Insights folded into this one by cause (`collapseByCause`); their subjects are in `relatedSubjects`. */
    foldedIds: z.array(z.string().min(1)).optional(),
    /** The decision this insight asks of its reader; set by exec/pm-facing detectors. */
    decision: InsightDecisionSchema.optional(),
    /** Ranked, >= 1; each is a ready-to-send tool call. Insights never act on their own. */
    next: z.array(NextActionSchema).min(1),
    /**
     * Calls that replace `next` for one role whose preset cannot send them (a worker has no
     * `agent_manage`). Applied and removed when a digest is built for that role.
     */
    nextByRole: z.partialRecord(InsightRoleSchema, z.array(NextActionSchema).min(1)).optional(),
    firstSeenAt: z.iso.datetime({ offset: true }),
    ack: InsightAckSchema.optional(),
    snooze: InsightSnoozeSchema.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.family !== familyOf(v.type)) {
      ctx.addIssue({
        code: "custom",
        path: ["family"],
        message: `family must be ${familyOf(v.type)} for ${v.type}`,
      });
    }
  });
export type Insight = z.infer<typeof InsightSchema>;

export const SuppressedSummarySchema = z.object({
  count: z.number().int().nonnegative(),
  byType: z.record(z.string(), z.number().int().positive()),
});
export type SuppressedSummary = z.infer<typeof SuppressedSummarySchema>;

/** Role-shaped top-K list of insights; nothing is hidden silently (`suppressed`). */
export const AttentionDigestSchema = z.object({
  role: InsightRoleSchema,
  generatedAt: z.iso.datetime({ offset: true }),
  items: z.array(InsightSchema),
  /** Everything visible to the role (not hidden by ack, snooze or minSeverity), paged by `limit` + `cursor`. */
  pageInfo: PageInfoSchema,
  /** Count of visible insights; reported on the first page only. */
  total: z.number().int().nonnegative().optional(),
  /** What ack, snooze and minSeverity hid; nothing is hidden silently. */
  suppressed: SuppressedSummarySchema,
});
export type AttentionDigest = z.infer<typeof AttentionDigestSchema>;

/** Persisted as JSON on the `agent-registry` orphan branch (sha compare-and-swap). */
export const InsightStateDocumentSchema = z.object({
  version: z.literal(1),
  updatedAt: z.iso.datetime({ offset: true }),
  /** insight id -> first time a detector raised it (gives `sinceMinutes`/trend). */
  firstSeen: z.record(z.string(), z.iso.datetime({ offset: true })),
  acks: z.record(z.string(), InsightAckSchema),
  snoozes: z.record(z.string(), InsightSnoozeSchema),
});
export type InsightStateDocument = z.infer<typeof InsightStateDocumentSchema>;
