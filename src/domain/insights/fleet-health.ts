import {
  type AgentHealth,
  type AgentHealthCounts,
  classifyAgentHealth,
  countHealth,
  isBudgetSpent,
  staleLimitFor,
} from "../agent-health";
import type { StalePolicy } from "../policy";
import type { ProjectSnapshot, SnapshotAgent } from "./snapshot";

/** Issue number a task id names (`"42"`), else undefined. */
function taskNumber(taskId: string | undefined): number | undefined {
  return taskId !== undefined && /^\d+$/.test(taskId) && Number(taskId) > 0
    ? Number(taskId)
    : undefined;
}

/**
 * The freshest sign of life of a snapshot agent: its registry beat or the heartbeat on the
 * item it holds (working agents beat onto the item), else its registration time.
 */
export function snapshotLastSeen(
  agent: SnapshotAgent,
  snapshot: ProjectSnapshot
): string | undefined {
  const number = taskNumber(agent.currentTaskId);
  const itemBeat =
    number === undefined ? undefined : snapshot.items.find((i) => i.number === number)?.heartbeat;
  const beats = [agent.lastHeartbeat, itemBeat].filter((b): b is string => b !== undefined);
  return beats.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? agent.registeredAt;
}

/** One agent of the snapshot, classified by the shared health rule. */
export function classifySnapshotAgent(
  agent: SnapshotAgent,
  snapshot: ProjectSnapshot,
  policy: StalePolicy,
  now: Date
): AgentHealth {
  return classifyAgentHealth(
    {
      status: agent.status,
      ...(agent.role === undefined ? {} : { role: agent.role }),
      ...(agent.currentTaskId === undefined ? {} : { currentTaskId: agent.currentTaskId }),
      ...(agent.external === undefined ? {} : { external: agent.external }),
      lastSeenAt: snapshotLastSeen(agent, snapshot),
      ...(agent.budget === undefined
        ? {}
        : {
            budgetExhausted: isBudgetSpent({
              usedTokens: agent.budget.used,
              totalTokens: agent.budget.total,
              hardStop: agent.budget.hardStop,
            }),
          }),
    },
    { now: now.getTime(), staleLimitMinutes: staleLimitFor(policy, agent.role) }
  );
}

export interface SnapshotFleetHealth {
  /** Every agent with its health, in registry order. */
  agents: Array<{ agent: SnapshotAgent; health: AgentHealth }>;
  counts: AgentHealthCounts;
}

/** The whole fleet of a snapshot, classified once. */
export function classifySnapshotFleet(
  snapshot: ProjectSnapshot,
  policy: StalePolicy,
  now: Date
): SnapshotFleetHealth {
  const agents = snapshot.agents.map((agent) => ({
    agent,
    health: classifySnapshotAgent(agent, snapshot, policy, now),
  }));
  return { agents, counts: countHealth(agents.map((a) => a.health)) };
}
