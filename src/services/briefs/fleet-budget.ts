import {
  type BudgetOwnerInput,
  type FleetBudgetBrief,
  projectExhaustionAt,
  summarizeFleetBudget,
} from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import type { SnapshotAgent } from "../../domain/insights/snapshot";
import { countOf, plural } from "../../domain/text";
import { snapshotCaveats } from "./helpers";
import { envelope, LIST_CAP } from "./shared";
import type { BriefDeps } from "./types";

const DEFAULT_WARNING_FRACTION = 0.8;

/** Token burn rolled up to budget owners (root ancestors), most urgent first. */
export async function fleetBudget(deps: BriefDeps, projectId: string): Promise<FleetBudgetBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const byOwner = new Map<string, BudgetOwnerInput>();
  const unbudgetedRoots: string[] = [];
  const agentsById = new Map(snapshot.agents.map((a) => [a.id, a]));
  for (const agent of snapshot.agents) {
    const owned = ownedBudget(agent, agentsById, now);
    if (owned === undefined) {
      if (agent.parentId === undefined) unbudgetedRoots.push(agent.id);
      continue;
    }
    // The owner's own record is authoritative; a subagent only fills in if the owner is absent.
    if (owned.agentId === agent.id || !byOwner.has(owned.agentId)) {
      byOwner.set(owned.agentId, owned);
    }
  }
  const fleet = summarizeFleetBudget([...byOwner.values()], now);
  const caveats = snapshotCaveats(snapshot);
  if (unbudgetedRoots.length > 0) {
    caveats.push(
      `${countOf(unbudgetedRoots.length, "agent")} ${plural(unbudgetedRoots.length, "has", "have")} no budget and ${plural(unbudgetedRoots.length, "is", "are")} not counted: ${unbudgetedRoots.slice(0, LIST_CAP).join(", ")}.`
    );
  }
  caveats.push(
    "Exhaustion times are linear projections: tokens used so far divided by time since the budget window began (last reset, else registration). Recent bursts or idle spells are not reflected; no projection is shown without spend."
  );
  const nextActions: NextAction[] = fleet.owners
    .filter((o) => o.state !== "ok")
    .slice(0, LIST_CAP)
    .map((o) => ({
      tool: "agent_manage",
      args: { action: "get_budget", agentId: o.agentId },
      effect: "read" as const,
      reason:
        o.state === "exhausted"
          ? `${o.agentId} is out of budget (${o.usagePercent}% used); decide whether to raise it with set_budget.`
          : `${o.agentId} is at ${o.usagePercent}% of its budget.`,
    }));
  return { ...envelope(snapshot, now, caveats, nextActions), fleet };
}

function ownedBudget(
  agent: SnapshotAgent,
  byId: ReadonlyMap<string, SnapshotAgent>,
  now: Date
): BudgetOwnerInput | undefined {
  const b = agent.budget;
  if (b === undefined) return undefined;
  const ownerId = b.ownerId ?? agent.id;
  const since = b.lastResetAt ?? (byId.get(ownerId) ?? agent).registeredAt;
  const projectedExhaustionAt = projectExhaustionAt({
    usedTokens: b.used,
    totalTokens: b.total,
    since,
    now,
  });
  return {
    agentId: ownerId,
    totalTokens: b.total,
    usedTokens: b.used,
    warningFraction: b.warningFraction ?? DEFAULT_WARNING_FRACTION,
    ...(projectedExhaustionAt !== undefined ? { projectedExhaustionAt } : {}),
  };
}
