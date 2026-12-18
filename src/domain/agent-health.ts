import type { NextAction } from "./contract/actions";
import { type StalePolicy, staleMinutesFor } from "./policy";

/**
 * The ONE definition of an agent's health. Every surface that says "exhausted",
 * "stale", "idle" or "blocked" (attention, swarm status, insights, get_budget, the
 * dashboard fleet view) classifies through {@link classifyAgentHealth}, so the same
 * registry always yields the same counts.
 *
 * Precedence, most urgent first: a spent budget, then deliberately away (`offline`),
 * then silent past the stale limit, then self-reported `blocked`, then holding work
 * (`working`), else `idle`. An agent is in exactly one state.
 */
export const AGENT_HEALTH_STATES = [
  "exhausted",
  "stale",
  "blocked",
  "working",
  "idle",
  "offline",
] as const;
export type AgentHealthState = (typeof AGENT_HEALTH_STATES)[number];

/** True when a hard-stop budget has no tokens left. `hardStop` defaults to true. */
export function isBudgetSpent(budget: {
  usedTokens: number;
  totalTokens: number;
  hardStop?: boolean;
}): boolean {
  return budget.hardStop !== false && budget.usedTokens >= budget.totalTokens;
}

export interface AgentHealthInput {
  /** Registry status (`idle`, `working`, `blocked`, `needs_review`, `offline`, `budget_exhausted`). */
  status: string;
  role?: string;
  currentTaskId?: string;
  /** Lives outside this server (Copilot): it cannot heartbeat, so silence never makes it stale. */
  external?: boolean;
  /** Freshest known sign of life (registry beat or claimed item's beat), else registration time. */
  lastSeenAt?: string;
  /**
   * Whether the agent's budget (its root owner's) is spent, from {@link isBudgetSpent}.
   * `undefined` when the budget is unknown: the registry status then decides.
   */
  budgetExhausted?: boolean;
}

export interface AgentHealth {
  state: AgentHealthState;
  /** Minutes since the agent was last heard from; absent when never. */
  silentMinutes?: number;
  /** The silence limit this agent was judged against. */
  staleLimitMinutes: number;
  holdsClaim: boolean;
}

/** Counts by state; always sums to the number of classified agents. */
export type AgentHealthCounts = Record<AgentHealthState, number>;

/** Classify one agent at `now` (epoch ms) against its silence limit. */
export function classifyAgentHealth(
  agent: AgentHealthInput,
  context: { now: number; staleLimitMinutes: number }
): AgentHealth {
  const holdsClaim = agent.currentTaskId !== undefined;
  const lastSeen = agent.lastSeenAt === undefined ? Number.NaN : Date.parse(agent.lastSeenAt);
  // Staleness compares the exact silence, as `reclaim_stale` does; the reported minutes are whole.
  const silentExact = Number.isNaN(lastSeen)
    ? undefined
    : Math.max(0, context.now - lastSeen) / 60_000;
  const silentMinutes = silentExact === undefined ? undefined : Math.floor(silentExact);
  const verdict = (state: AgentHealthState): AgentHealth => ({
    state,
    ...(silentMinutes === undefined ? {} : { silentMinutes }),
    staleLimitMinutes: context.staleLimitMinutes,
    holdsClaim,
  });

  const exhausted = agent.budgetExhausted ?? agent.status === "budget_exhausted";
  if (exhausted) return verdict("exhausted");
  if (agent.status === "offline") return verdict("offline");

  // A task awaiting review sits with the reviewer by design; external workers have no heartbeat.
  const exempt = agent.external === true || agent.status === "needs_review";
  if (!exempt) {
    const silentTooLong =
      silentExact === undefined ? holdsClaim : silentExact > context.staleLimitMinutes;
    if (silentTooLong) return verdict("stale");
  }
  if (agent.status === "blocked") return verdict("blocked");
  if (holdsClaim || agent.status === "working" || agent.status === "needs_review") {
    return verdict("working");
  }
  return verdict("idle");
}

/** The silence limit for a role: a flat override when given, else the team policy's. */
export function staleLimitFor(
  policy: StalePolicy,
  role: string | undefined,
  flatOverrideMinutes?: number
): number {
  return flatOverrideMinutes !== undefined && flatOverrideMinutes > 0
    ? flatOverrideMinutes
    : staleMinutesFor(policy, role);
}

export function emptyHealthCounts(): AgentHealthCounts {
  return { exhausted: 0, stale: 0, blocked: 0, working: 0, idle: 0, offline: 0 };
}

export function countHealth(healths: Iterable<AgentHealth>): AgentHealthCounts {
  const counts = emptyHealthCounts();
  for (const health of healths) counts[health.state] += 1;
  return counts;
}

/** Sort rank, most urgent first: exhausted, stale holding a claim, stale, blocked, working, idle, offline. */
export function healthSeverityRank(health: AgentHealth): number {
  switch (health.state) {
    case "exhausted":
      return 0;
    case "stale":
      return health.holdsClaim ? 1 : 2;
    case "blocked":
      return 3;
    case "working":
      return 4;
    case "idle":
      return 5;
    case "offline":
      return 6;
  }
}

/** An agent id with the health it was classified into. */
export interface ClassifiedAgent {
  id: string;
  health: AgentHealth;
}

/**
 * The calls that clear a group of stale agents in bulk: preview freeing the claims of the
 * ones holding work, and preview removing the ones holding none. Both judge every agent by
 * its own role's limit in the team policy (the reclaim default), so a group of several names
 * no ids; the registry sweep takes only a flat limit, so it gets the largest role limit among
 * the agents, which can only list agents that are stale under every role's rule.
 */
export function staleBulkNext(stale: readonly ClassifiedAgent[]): NextAction[] {
  const holding = stale.filter((a) => a.health.holdsClaim);
  const idle = stale.filter((a) => !a.health.holdsClaim);
  const only = stale.length === 1 ? stale[0] : undefined;
  const next: NextAction[] = [];
  if (holding.length > 0) {
    next.push({
      tool: "agent_manage",
      args: {
        action: "reclaim_stale",
        ...(only ? { agentIds: [only.id] } : {}),
        dryRun: true,
      },
      effect: "write",
      reason: `Preview freeing ${holding.length} stale claim${holding.length === 1 ? "" : "s"}`,
    });
  }
  if (idle.length > 0) {
    const limit = Math.max(...idle.map((a) => a.health.staleLimitMinutes));
    next.push({
      tool: "agent_manage",
      args: {
        action: "cleanup_registry",
        ...(limit === DEFAULT_CLEANUP_STALE_MINUTES ? {} : { staleAfterMinutes: limit }),
        dryRun: true,
      },
      effect: "destructive",
      reason: `Preview removing ${idle.length} stale agent${idle.length === 1 ? "" : "s"} with no claim`,
    });
  }
  return next;
}

/** The flat silence limit `cleanup_registry` applies when none is passed. */
const DEFAULT_CLEANUP_STALE_MINUTES = 30;
