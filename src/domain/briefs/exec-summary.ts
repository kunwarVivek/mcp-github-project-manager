import { z } from "zod";
import { BriefDecisionSchema, isoDateTime } from "./common";

const MS_PER_DAY = 86_400_000;
const MAX_REASONS = 3;

export const ExecVerdictSchema = z.enum(["on_track", "at_risk", "off_track", "unknown"]);
export type ExecVerdict = z.infer<typeof ExecVerdictSchema>;

export const ExecSummarySchema = z.object({
  verdict: ExecVerdictSchema,
  headline: z.string().min(1),
  /** Why, at most three, strongest first. */
  reasons: z.array(z.string().min(1)).max(MAX_REASONS),
  milestone: z
    .object({
      number: z.number().int(),
      title: z.string(),
      dueOn: isoDateTime.optional(),
      forecastAt: isoDateTime.optional(),
      /** forecastAt - dueOn in whole days (positive = late). */
      slipDays: z.number().int().optional(),
    })
    .optional(),
  spend: z.object({
    usedTokens: z.number().nonnegative(),
    totalTokens: z.number().nonnegative(),
    burnPerDay: z.number().nonnegative().optional(),
    costPerClosedItem: z.number().nonnegative().optional(),
    projectedExhaustionAt: isoDateTime.optional(),
    /** True when the budget is projected to run out before the milestone's due date. */
    runsOutBeforeDue: z.boolean().optional(),
  }),
  decisions: z.array(BriefDecisionSchema),
  trend: z
    .object({
      slipDaysDelta7d: z.number().optional(),
      scopeAdded7d: z.number().optional(),
      throughputDelta7d: z.number().optional(),
    })
    .optional(),
});
export type ExecSummary = z.infer<typeof ExecSummarySchema>;

export interface ExecSummaryInput extends Omit<ExecSummary, "reasons" | "spend" | "milestone"> {
  reasons: readonly string[];
  milestone?: {
    number: number;
    title: string;
    dueOn?: string;
    forecastAt?: string;
    slipDays?: number;
  };
  spend: Omit<ExecSummary["spend"], "runsOutBeforeDue">;
}

/**
 * Normalizes an exec summary: keeps the three strongest reasons, derives `slipDays` and
 * `runsOutBeforeDue` from the dates when the caller did not, and drops undefined fields.
 */
export function buildExecSummary(input: ExecSummaryInput): ExecSummary {
  const { milestone, spend } = input;
  const due = milestone?.dueOn === undefined ? undefined : Date.parse(milestone.dueOn);
  const forecast =
    milestone?.forecastAt === undefined ? undefined : Date.parse(milestone.forecastAt);
  const slipDays =
    milestone?.slipDays ??
    (due !== undefined && forecast !== undefined
      ? Math.ceil((forecast - due) / MS_PER_DAY)
      : undefined);
  const exhaustion =
    spend.projectedExhaustionAt === undefined ? undefined : Date.parse(spend.projectedExhaustionAt);
  const runsOutBeforeDue =
    exhaustion !== undefined && due !== undefined ? exhaustion < due : undefined;
  return {
    verdict: input.verdict,
    headline: input.headline,
    reasons: input.reasons.slice(0, MAX_REASONS),
    ...(milestone
      ? { milestone: { ...milestone, ...(slipDays !== undefined ? { slipDays } : {}) } }
      : {}),
    spend: { ...spend, ...(runsOutBeforeDue !== undefined ? { runsOutBeforeDue } : {}) },
    decisions: input.decisions,
    ...(input.trend ? { trend: input.trend } : {}),
  };
}
