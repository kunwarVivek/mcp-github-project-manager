import { z } from "zod";
import { NextActionSchema } from "../contract/actions";

const iso = z.iso.datetime({ offset: true });

export const SwarmAttentionReasonSchema = z.enum([
  "stale",
  "blocked",
  "budget_warning",
  "budget_exhausted",
  "idle_with_work_available",
]);
export type SwarmAttentionReason = z.infer<typeof SwarmAttentionReasonSchema>;

/** Only agents that need a decision appear; healthy agents are counted, not listed. */
export const SwarmAttentionSchema = z.object({
  asOf: iso,
  agentsTotal: z.number().int().nonnegative(),
  healthy: z.number().int().nonnegative(),
  attention: z.array(
    z.object({
      agentId: z.string().min(1),
      reason: SwarmAttentionReasonSchema,
      detail: z.string().min(1),
      sinceMinutes: z.number().nonnegative().optional(),
      next: z.array(NextActionSchema).min(1),
    })
  ),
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
