import { z } from "zod";
import { AGENT_HEALTH_STATES } from "../agent-health";
import type { SnapshotItem } from "../insights/snapshot";
import { isoDateTime } from "./common";

/**
 * The agent a work item is attributed to by its own record: the claim holder, else (closed work
 * only) the agent its newest hand-over comment names. Handing work over clears the claim, so a
 * closed item has no holder. `undefined` = nothing on the item names one.
 */
export function attributedAgentId(
  item: Pick<SnapshotItem, "claimedBy" | "state" | "deliveredBy">
): string | undefined {
  return item.claimedBy ?? (item.state === "closed" ? item.deliveredBy : undefined);
}

/**
 * Whether `item` is the agent's: attributed to it, or attributed to nobody and still named by the
 * agent's registry `currentTaskId` (a submitter keeps the pointer until a verdict). The one rule
 * scorecards and the per-agent charts share.
 */
export function itemBelongsTo(
  item: Pick<SnapshotItem, "claimedBy" | "state" | "deliveredBy" | "number">,
  agent: { id: string; currentTaskId?: string }
): boolean {
  const owner = attributedAgentId(item);
  return owner === undefined ? agent.currentTaskId === String(item.number) : owner === agent.id;
}

export const AgentScorecardSchema = z.object({
  agentId: z.string().min(1),
  name: z.string().min(1),
  role: z.string().min(1),
  health: z.enum(AGENT_HEALTH_STATES),
  closed: z.number().int().nonnegative(),
  mergedPrs: z.number().int().nonnegative(),
  /** Share (0..1) of reviewed submissions approved first time; absent when nothing was reviewed. */
  firstPassRate: z.number().min(0).max(1).optional(),
  reworkCount: z.number().int().nonnegative(),
  /** Rejections ÷ submissions over the agent's reviewed work (each rejection follows a submission); absent when nothing was submitted. */
  reworkRate: z.number().min(0).max(1).optional(),
  /** Mean submissions it took to get closed work approved (1 = always first time); absent when nothing closed in the window. */
  meanCyclesToApprove: z.number().min(1).optional(),
  /** True when a counted item's rejections come from the snapshot's 10-comment window (a lower bound); false = every thread was counted in full. */
  approximate: z.boolean().optional(),
  tokensUsed: z.number().nonnegative(),
  /** tokensUsed / mergedPrs; absent when no PR merged. */
  costPerMergedPr: z.number().nonnegative().optional(),
  cycleTimeP50Hours: z.number().nonnegative().optional(),
});
export type AgentScorecard = z.infer<typeof AgentScorecardSchema>;

export const AgentScorecardsSchema = z.object({
  agents: z.array(AgentScorecardSchema),
  window: z.object({ from: isoDateTime, to: isoDateTime, days: z.number().positive() }),
});
export type AgentScorecards = z.infer<typeof AgentScorecardsSchema>;

/** `undefined` instead of NaN/Infinity when the denominator is zero. */
export function ratio(numerator: number, denominator: number): number | undefined {
  return denominator > 0 ? numerator / denominator : undefined;
}

export function costPerMergedPr(tokensUsed: number, mergedPrs: number): number | undefined {
  return ratio(tokensUsed, mergedPrs);
}

/** Most closed first, then most merged PRs, then agent id for a stable order. */
export function buildAgentScorecards(
  agents: readonly AgentScorecard[],
  window: AgentScorecards["window"]
): AgentScorecards {
  return {
    agents: [...agents].sort(
      (a, b) =>
        b.closed - a.closed || b.mergedPrs - a.mergedPrs || a.agentId.localeCompare(b.agentId)
    ),
    window,
  };
}
