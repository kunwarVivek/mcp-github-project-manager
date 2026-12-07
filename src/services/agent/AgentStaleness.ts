import type { Agent } from "../../domain/agent-orchestration-types";
import { DEFAULT_HEARTBEAT_TIMEOUT_MINUTES } from "../../domain/agent-orchestration-types";

/**
 * The one staleness rule for the fleet: swarm status, activity, smart_assign,
 * rebalance, metrics and registry cleanup all judge an agent against the same
 * window, whatever its status, and all take it as `staleAfterMinutes`.
 */
export const DEFAULT_STALE_AFTER_MINUTES = DEFAULT_HEARTBEAT_TIMEOUT_MINUTES;

/** The stale window in milliseconds; falls back to the fleet default when unset or non-positive. */
export function staleThresholdMs(staleAfterMinutes?: number): number {
  const minutes =
    staleAfterMinutes != null && staleAfterMinutes > 0
      ? staleAfterMinutes
      : DEFAULT_STALE_AFTER_MINUTES;
  return minutes * 60_000;
}

/**
 * When the agent was last heard from: the freshest known heartbeat (pass the
 * resolver's value for a working agent), else the registry beat, else its
 * registration time.
 */
export function lastSeenAt(agent: Agent, heartbeat?: string): string {
  return heartbeat ?? agent.lastHeartbeat ?? agent.registeredAt;
}

/** True when the agent has not been heard from within `staleMs`. Any status can be stale. */
export function isAgentStale(
  agent: Agent,
  now: number,
  staleMs: number,
  heartbeat?: string
): boolean {
  return now - new Date(lastSeenAt(agent, heartbeat)).getTime() > staleMs;
}

/** True when the agent hit its hard budget stop (status or counters). */
export function isBudgetExhausted(agent: Agent): boolean {
  const budget = agent.budget;
  return (
    agent.status === "budget_exhausted" ||
    (budget?.hardStop === true && budget.usedTokens >= budget.totalTokens)
  );
}
