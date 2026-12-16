import { z } from "zod";
import { IssueRefSchema } from "./common";

export const CapacityDemandSchema = z.object({
  priority: z.string().min(1),
  readyCount: z.number().int().nonnegative(),
  points: z.number().nonnegative().optional(),
  /** Labels the ready work carries (what an agent must be able to do). */
  labels: z.array(z.string().min(1)),
});
export type CapacityDemand = z.infer<typeof CapacityDemandSchema>;

export const CapacitySupplySchema = z.object({
  role: z.string().min(1),
  idleAgents: z.number().int().nonnegative(),
  agentIds: z.array(z.string().min(1)),
  capabilities: z.array(z.string().min(1)),
});
export type CapacitySupply = z.infer<typeof CapacitySupplySchema>;

export const CapacitySchema = z.object({
  demand: z.array(CapacityDemandSchema),
  supply: z.array(CapacitySupplySchema),
  /** Plain-language mismatches between demand and supply. */
  gaps: z.array(z.string().min(1)),
  /** Ready work no registered idle agent can take. */
  unassignable: z.array(IssueRefSchema),
});
export type Capacity = z.infer<typeof CapacitySchema>;

export interface CapacityInput {
  demand: CapacityDemand[];
  supply: CapacitySupply[];
  unassignable?: Capacity["unassignable"];
}

/** Derives `gaps`: ready work with no idle agent at all, and demanded labels no idle agent covers. */
export function buildCapacity(input: CapacityInput): Capacity {
  const gaps: string[] = [];
  const ready = input.demand.reduce((n, d) => n + d.readyCount, 0);
  const idle = input.supply.reduce((n, s) => n + s.idleAgents, 0);
  if (ready > 0 && idle === 0) {
    gaps.push(`${ready} ready item(s) and no idle agent to take them.`);
  } else if (ready === 0 && idle > 0) {
    gaps.push(`${idle} idle agent(s) and no ready work.`);
  }
  if (idle > 0) {
    const covered = new Set(
      input.supply.filter((s) => s.idleAgents > 0).flatMap((s) => s.capabilities)
    );
    const missing = new Set<string>();
    for (const d of input.demand) {
      if (d.readyCount === 0) continue;
      for (const label of d.labels) if (!covered.has(label)) missing.add(label);
    }
    for (const label of [...missing].sort()) {
      gaps.push(`Ready work labelled "${label}" has no idle agent with that capability.`);
    }
  }
  return {
    demand: input.demand,
    supply: input.supply,
    gaps,
    unassignable: input.unassignable ?? [],
  };
}

export const AssignmentProposalSchema = z.object({
  agentId: z.string().min(1),
  issue: IssueRefSchema,
  score: z.number(),
  reason: z.string().min(1),
});

export const RebalanceProposalSchema = z.object({
  fromAgentId: z.string().min(1),
  toAgentId: z.string().min(1).optional(),
  issue: IssueRefSchema,
  reason: z.string().min(1),
});

export const AssignmentPlanSchema = z.object({
  proposals: z.array(AssignmentProposalSchema),
  rebalance: z.array(RebalanceProposalSchema),
});
export type AssignmentPlan = z.infer<typeof AssignmentPlanSchema>;

/** Best score first; an issue and an agent each appear in at most one proposal. */
export function buildAssignmentPlan(input: AssignmentPlan): AssignmentPlan {
  const agents = new Set<string>();
  const issues = new Set<number>();
  const proposals: AssignmentPlan["proposals"] = [];
  for (const p of [...input.proposals].sort((a, b) => b.score - a.score)) {
    if (agents.has(p.agentId) || issues.has(p.issue.number)) continue;
    agents.add(p.agentId);
    issues.add(p.issue.number);
    proposals.push(p);
  }
  return { proposals, rebalance: input.rebalance };
}
