import { isBudgetSpent } from "../../domain/agent-health";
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

/**
 * True for workers that live outside this server (the Copilot coding agent's synthetic
 * `copilot-<n>` agents). They cannot heartbeat, so their liveness is the GitHub PR state
 * (CopilotWorkerService.sync), never a heartbeat window.
 */
export function isExternalWorker(agent: Agent): boolean {
  return typeof agent.metadata?.external === "string";
}

/**
 * True when the agent has not been heard from within `staleMs`. Any status can be stale,
 * except external workers, which have no heartbeat to miss.
 */
export function isAgentStale(
  agent: Agent,
  now: number,
  staleMs: number,
  heartbeat?: string
): boolean {
  if (isExternalWorker(agent)) return false;
  return now - new Date(lastSeenAt(agent, heartbeat)).getTime() > staleMs;
}

/**
 * True when the agent hit its hard budget stop. The counters decide when the record has a
 * budget; the status only for a subagent, whose budget lives on its root owner.
 */
export function isBudgetExhausted(agent: Agent): boolean {
  return agent.budget ? isBudgetSpent(agent.budget) : agent.status === "budget_exhausted";
}
