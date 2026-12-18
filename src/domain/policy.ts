import { z } from "zod";
import type { ActionEffect } from "./contract/actions";
import { type InsightBands, validateBands } from "./insights/scoring";
import {
  InsightThresholdOverridesSchema,
  InsightThresholdPatchSchema,
  patchInsightThresholds,
} from "./insights/thresholds";

/** `tool.action` or `tool.*`. */
const DenyPatternSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]*\.(?:[a-z][a-z0-9_]*|\*)$/,
    "deny entry must be 'tool.action' or 'tool.*'"
  );

/**
 * Server-side permission policy. `readOnly` refuses every action whose effect is
 * not `read`; `deny` refuses named actions regardless of effect.
 */
export const ActionPolicySchema = z.object({
  readOnly: z.boolean().default(false),
  deny: z.array(DenyPatternSchema).default([]),
});
export type ActionPolicy = z.infer<typeof ActionPolicySchema>;

export const DEFAULT_ACTION_POLICY: ActionPolicy = { readOnly: false, deny: [] };

/** Why the action is refused, or `undefined` when allowed. */
export function actionDenialReason(
  policy: ActionPolicy,
  tool: string,
  action: string,
  effect: ActionEffect
): string | undefined {
  if (policy.readOnly && effect !== "read") {
    return `read-only mode: ${tool}.${action} is a ${effect} action`;
  }
  const hit = policy.deny.find((entry) => entry === `${tool}.${action}` || entry === `${tool}.*`);
  if (hit !== undefined) return `denied by policy (${hit})`;
  return undefined;
}

export function isActionAllowed(
  policy: ActionPolicy,
  tool: string,
  action: string,
  effect: ActionEffect
): boolean {
  return actionDenialReason(policy, tool, action, effect) === undefined;
}

/** One staleness threshold (30 min) with per-agent-role overrides, in minutes. */
export const StalePolicySchema = z.object({
  defaultMinutes: z.number().positive().default(30),
  perRole: z.record(z.string(), z.number().positive()).default({}),
});
export type StalePolicy = z.infer<typeof StalePolicySchema>;

export const DEFAULT_STALE_POLICY: StalePolicy = { defaultMinutes: 30, perRole: {} };

export function staleMinutesFor(policy: StalePolicy, role: string | undefined): number {
  if (role === undefined) return policy.defaultMinutes;
  return policy.perRole[role] ?? policy.defaultMinutes;
}

/**
 * Work-loop gates. `requireReview`: a task completes only through an approved
 * review. `requireLinkedPr`: a work product must reference a PR that links the
 * issue (closing keyword), unless the submitter states why there is no PR.
 */
export const WorkLoopPolicySchema = z.object({
  requireReview: z.boolean().default(true),
  requireLinkedPr: z.boolean().default(true),
  /** When true, approve/reject by an agent whose role is not `reviewer` is refused `NOT_A_REVIEWER`. */
  reviewerRoleRequired: z.boolean().default(false),
});
export type WorkLoopPolicy = z.infer<typeof WorkLoopPolicySchema>;

export const DEFAULT_WORK_LOOP_POLICY: WorkLoopPolicy = {
  requireReview: true,
  requireLinkedPr: true,
  reviewerRoleRequired: false,
};

/** Severity bands: a score at or above `critical` is critical, and so on down; strictly descending in (0, 100]. */
export const InsightBandsSchema = z
  .strictObject({
    critical: z.number(),
    high: z.number(),
    medium: z.number(),
  })
  .refine((bands: InsightBands) => validateBands(bands), {
    message: "bands must be strictly descending within (0, 100]: critical > high > medium > 0",
  });

/**
 * Insight handling. `ackTtlHours`: how long an acknowledgement hides an insight when the caller
 * names no ttl. `thresholds`: the team's overrides of DEFAULT_INSIGHT_THRESHOLDS (only the keys
 * it changed; the rest stay at the defaults). `bands`: the team's severity bands; absent means
 * DEFAULT_INSIGHT_BANDS.
 */
export const InsightsPolicySchema = z.object({
  ackTtlHours: z.number().positive().default(168),
  thresholds: InsightThresholdOverridesSchema.default({}),
  bands: InsightBandsSchema.optional(),
});
export type InsightsPolicy = z.infer<typeof InsightsPolicySchema>;

export const DEFAULT_INSIGHTS_POLICY: InsightsPolicy = { ackTtlHours: 168, thresholds: {} };

/**
 * Team process policy, persisted as JSON on the `agent-registry` orphan branch
 * (sha compare-and-swap) and editable through the tool surface. Operator
 * security settings (read-only mode, deny-list, repo allow-list) are NOT here:
 * they come from the environment so no caller can widen them.
 */
export const OpsPolicyDocumentSchema = z.object({
  version: z.literal(1),
  updatedAt: z.iso.datetime({ offset: true }),
  stale: StalePolicySchema,
  workLoop: WorkLoopPolicySchema.default(DEFAULT_WORK_LOOP_POLICY),
  insights: InsightsPolicySchema.default(DEFAULT_INSIGHTS_POLICY),
});
export type OpsPolicyDocument = z.infer<typeof OpsPolicyDocumentSchema>;

export function defaultOpsPolicyDocument(now: Date): OpsPolicyDocument {
  return {
    version: 1,
    updatedAt: now.toISOString(),
    stale: { ...DEFAULT_STALE_POLICY },
    workLoop: { ...DEFAULT_WORK_LOOP_POLICY },
    insights: { ...DEFAULT_INSIGHTS_POLICY, thresholds: {} },
  };
}

/** The effective team policy: the registry document, or the defaults when none is stored. */
export interface OpsPolicyProvider {
  get(): Promise<OpsPolicyDocument>;
}

/**
 * A partial change to the team policy. Only the named fields change: omitted
 * fields keep their stored value. `stale.perRole` merges by role; a role set to
 * `null` drops its override (it falls back to `defaultMinutes`).
 */
export const StalePolicyPatchSchema = z.strictObject({
  defaultMinutes: z.number().positive().optional(),
  perRole: z.record(z.string().min(1), z.number().positive().nullable()).optional(),
});
export const WorkLoopPolicyPatchSchema = z.strictObject({
  requireReview: z.boolean().optional(),
  requireLinkedPr: z.boolean().optional(),
  reviewerRoleRequired: z.boolean().optional(),
});
export const InsightsPolicyPatchSchema = z.strictObject({
  ackTtlHours: z.number().positive().optional(),
  /** Per key: a number sets the override, `null` drops it; an unknown key is refused. */
  thresholds: InsightThresholdPatchSchema.optional(),
  /** Replaces the severity bands as a whole (all three keys). */
  bands: InsightBandsSchema.optional(),
});
export const OpsPolicyPatchSchema = z
  .strictObject({
    stale: StalePolicyPatchSchema.optional(),
    workLoop: WorkLoopPolicyPatchSchema.optional(),
    insights: InsightsPolicyPatchSchema.optional(),
  })
  .refine(
    (patch) =>
      patch.stale?.defaultMinutes !== undefined ||
      Object.keys(patch.stale?.perRole ?? {}).length > 0 ||
      patch.workLoop?.requireReview !== undefined ||
      patch.workLoop?.requireLinkedPr !== undefined ||
      patch.workLoop?.reviewerRoleRequired !== undefined ||
      patch.insights?.ackTtlHours !== undefined ||
      patch.insights?.bands !== undefined ||
      Object.values(patch.insights?.thresholds ?? {}).some((value) => value !== undefined),
    { message: "the patch changes nothing: set at least one of stale.*, workLoop.* or insights.*" }
  );
export type OpsPolicyPatch = z.infer<typeof OpsPolicyPatchSchema>;

/** The document with `patch` applied; pure. `updatedAt` moves only when something changed. */
export function applyOpsPolicyPatch(
  document: OpsPolicyDocument,
  patch: OpsPolicyPatch,
  now: Date
): OpsPolicyDocument {
  const perRole = { ...document.stale.perRole };
  for (const [role, minutes] of Object.entries(patch.stale?.perRole ?? {})) {
    if (minutes === null) delete perRole[role];
    else perRole[role] = minutes;
  }
  const next: OpsPolicyDocument = {
    version: 1,
    updatedAt: document.updatedAt,
    stale: {
      defaultMinutes: patch.stale?.defaultMinutes ?? document.stale.defaultMinutes,
      perRole,
    },
    workLoop: {
      requireReview: patch.workLoop?.requireReview ?? document.workLoop.requireReview,
      requireLinkedPr: patch.workLoop?.requireLinkedPr ?? document.workLoop.requireLinkedPr,
      reviewerRoleRequired:
        patch.workLoop?.reviewerRoleRequired ?? document.workLoop.reviewerRoleRequired,
    },
    insights: {
      ackTtlHours: patch.insights?.ackTtlHours ?? document.insights.ackTtlHours,
      thresholds: patchInsightThresholds(document.insights.thresholds, patch.insights?.thresholds),
      ...((patch.insights?.bands ?? document.insights.bands) === undefined
        ? {}
        : { bands: patch.insights?.bands ?? document.insights.bands }),
    },
  };
  const changed =
    JSON.stringify({ ...next, updatedAt: "" }) !== JSON.stringify({ ...document, updatedAt: "" });
  return changed ? { ...next, updatedAt: now.toISOString() } : document;
}
