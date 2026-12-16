import { z } from "zod";
import { AGENT_HEALTH_STATES } from "../agent-health";
import { NextActionSchema } from "../contract/actions";
import { listResultSchema } from "../contract/list-result";

const iso = z.iso.datetime({ offset: true });

export const SwarmAttentionReasonSchema = z.enum([
  "stale",
  "blocked",
  "budget_warning",
  "budget_exhausted",
  "idle_with_work_available",
]);
export type SwarmAttentionReason = z.infer<typeof SwarmAttentionReasonSchema>;

export const SwarmAttentionRowSchema = z.object({
  agentId: z.string().min(1),
  reason: SwarmAttentionReasonSchema,
  /** Why this agent is listed; present in the `detail` view (a `summary` row leaves it to its group). */
  detail: z.string().min(1).optional(),
  sinceMinutes: z.number().nonnegative().optional(),
  /** Calls for this agent; present in the `detail` view, left to the group's bulk call in `summary`. */
  next: z.array(NextActionSchema).min(1).optional(),
});
export type SwarmAttentionRow = z.infer<typeof SwarmAttentionRowSchema>;

/** The agents sharing one reason, as one row: a count, a few examples and the one bulk call. */
export const SwarmAttentionGroupSchema = z.object({
  reason: SwarmAttentionReasonSchema,
  count: z.number().int().positive(),
  summary: z.string().min(1),
  /** Up to three agent ids, most urgent first. */
  examples: z.array(z.string().min(1)).max(3),
  next: z.array(NextActionSchema).min(1),
});
export type SwarmAttentionGroup = z.infer<typeof SwarmAttentionGroupSchema>;

/** Every agent in exactly one state, by the one health rule; the counts sum to `agentsTotal`. */
export const FleetHealthCountsSchema = z.object(
  Object.fromEntries(
    AGENT_HEALTH_STATES.map((state) => [state, z.number().int().nonnegative()])
  ) as {
    [state in (typeof AGENT_HEALTH_STATES)[number]]: z.ZodNumber;
  }
);

/**
 * Only agents that need a decision appear, one row per agent, most urgent first
 * (exhausted, stale holding a claim, stale, blocked, budget warning, idle with work), paged.
 * `groups` collapse the same rows by reason; healthy agents are counted, not listed.
 */
export const SwarmAttentionSchema = z.object({
  asOf: iso,
  agentsTotal: z.number().int().nonnegative(),
  healthy: z.number().int().nonnegative(),
  fleet: FleetHealthCountsSchema,
  groups: z.array(SwarmAttentionGroupSchema),
  attention: listResultSchema(SwarmAttentionRowSchema),
  reviewQueue: z.object({
    depth: z.number().int().nonnegative(),
    oldestMinutes: z.number().nonnegative().optional(),
    /** Every task awaiting review, longest wait first, each with the reviewer-side calls. */
    items: z.array(
      z.object({
        taskId: z.string().min(1),
        number: z.number().int().positive(),
        title: z.string(),
        url: z.string(),
        waitingMinutes: z.number().nonnegative(),
        /** Agent that submitted the work (it can never approve it). */
        submittedBy: z.string().min(1).optional(),
        next: z.array(NextActionSchema).min(1),
      })
    ),
  }),
  unclaimedReady: z.number().int().nonnegative(),
});
export type SwarmAttention = z.infer<typeof SwarmAttentionSchema>;

export const BudgetStateSchema = z.enum(["ok", "warning", "exhausted"]);
export type BudgetState = z.infer<typeof BudgetStateSchema>;

export function budgetState(used: number, total: number, warningFraction: number): BudgetState {
  if (total <= 0) return "exhausted";
  if (used >= total) return "exhausted";
  return used / total >= warningFraction ? "warning" : "ok";
}

export const FleetBudgetOwnerSchema = z.object({
  agentId: z.string().min(1),
  totalTokens: z.number().nonnegative(),
  usedTokens: z.number().nonnegative(),
  usagePercent: z.number().nonnegative(),
  state: BudgetStateSchema,
  projectedExhaustionAt: iso.optional(),
});
export type FleetBudgetOwner = z.infer<typeof FleetBudgetOwnerSchema>;

/** Budgets roll up to root-ancestor owners (subagents have none of their own). */
export const FleetBudgetSchema = z.object({
  asOf: iso,
  totalTokens: z.number().nonnegative(),
  usedTokens: z.number().nonnegative(),
  usagePercent: z.number().nonnegative(),
  warning: z.number().int().nonnegative(),
  exhausted: z.number().int().nonnegative(),
  owners: z.array(FleetBudgetOwnerSchema),
});
export type FleetBudget = z.infer<typeof FleetBudgetSchema>;

export interface BudgetOwnerInput {
  agentId: string;
  totalTokens: number;
  usedTokens: number;
  warningFraction: number;
  projectedExhaustionAt?: string;
}

/** Shorter windows give a burn rate too noisy to project from. */
const MIN_PROJECTION_WINDOW_MS = 60_000;
/** ISO-8601 years stop at 9999; a projection past that is "never" for any purpose here. */
const MAX_PROJECTION_MS = Date.UTC(9999, 0, 1);

/**
 * When the budget runs out if spend continues at its average rate since the window started
 * (linear: used / elapsed). `undefined` when not computable: no spend, no usable start, a window
 * under a minute, or already exhausted. A fast and a slow burner at the same fraction used get
 * different ETAs because the elapsed time differs.
 */
export function projectExhaustionAt(input: {
  usedTokens: number;
  totalTokens: number;
  /** Start of the budget window: the last reset, else registration. */
  since: string | undefined;
  now: Date;
}): string | undefined {
  const { usedTokens, totalTokens, now } = input;
  if (input.since === undefined || usedTokens <= 0 || usedTokens >= totalTokens) return undefined;
  const start = Date.parse(input.since);
  if (Number.isNaN(start)) return undefined;
  const elapsed = now.getTime() - start;
  if (elapsed < MIN_PROJECTION_WINDOW_MS) return undefined;
  const eta = now.getTime() + ((totalTokens - usedTokens) / usedTokens) * elapsed;
  return eta < MAX_PROJECTION_MS ? new Date(eta).toISOString() : undefined;
}

export function summarizeFleetBudget(owners: readonly BudgetOwnerInput[], now: Date): FleetBudget {
  const rows: FleetBudgetOwner[] = owners.map((o) => ({
    agentId: o.agentId,
    totalTokens: o.totalTokens,
    usedTokens: o.usedTokens,
    usagePercent: o.totalTokens > 0 ? Math.round((o.usedTokens / o.totalTokens) * 1000) / 10 : 100,
    state: budgetState(o.usedTokens, o.totalTokens, o.warningFraction),
    ...(o.projectedExhaustionAt !== undefined
      ? { projectedExhaustionAt: o.projectedExhaustionAt }
      : {}),
  }));
  // Most-urgent first: exhausted, warning, then highest usage.
  const rank: Record<BudgetState, number> = { exhausted: 0, warning: 1, ok: 2 };
  rows.sort(
    (a, b) =>
      rank[a.state] - rank[b.state] ||
      b.usagePercent - a.usagePercent ||
      a.agentId.localeCompare(b.agentId)
  );
  const totalTokens = rows.reduce((s, r) => s + r.totalTokens, 0);
  const usedTokens = rows.reduce((s, r) => s + r.usedTokens, 0);
  return {
    asOf: now.toISOString(),
    totalTokens,
    usedTokens,
    usagePercent: totalTokens > 0 ? Math.round((usedTokens / totalTokens) * 1000) / 10 : 0,
    warning: rows.filter((r) => r.state === "warning").length,
    exhausted: rows.filter((r) => r.state === "exhausted").length,
    owners: rows,
  };
}
