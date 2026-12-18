import {
  type AgentHealth,
  type AgentHealthCounts,
  type ClassifiedAgent,
  healthSeverityRank,
  staleBulkNext,
} from "../../domain/agent-health";
import {
  budgetState,
  type SwarmAttention,
  type SwarmAttentionGroup,
  type SwarmAttentionRow,
} from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import type { ListView } from "../../domain/contract/list-result";
import { classifySnapshotFleet } from "../../domain/insights/fleet-health";
import type { ProjectSnapshot, SnapshotAgent } from "../../domain/insights/snapshot";
import type { StalePolicy } from "../../domain/policy";
import { countOf, plural } from "../../domain/text";
import { pageOfArray } from "../agent/AgentQueryService";
import { issueRef } from "./helpers";

const DEFAULT_WARNING_FRACTION = 0.8;
const EXAMPLES_PER_GROUP = 2;

type Reason = SwarmAttentionRow["reason"];

/** Group order = row order: most urgent reason first. */
const REASON_ORDER: readonly Reason[] = [
  "budget_exhausted",
  "stale",
  "blocked",
  "budget_warning",
  "idle_with_work_available",
];

interface Row {
  row: SwarmAttentionRow;
  /** Sort rank: the health severity, then budget warning, then idle with work. */
  rank: number;
  health: AgentHealth;
}

function budgetPercent(agent: SnapshotAgent): number {
  const budget = agent.budget;
  return budget && budget.total > 0 ? Math.round((budget.used / budget.total) * 100) : 100;
}

/** A budget owner whose spend is at its warning fraction but not spent. */
function budgetWarning(agent: SnapshotAgent): boolean {
  const budget = agent.budget;
  if (budget === undefined || (budget.ownerId ?? agent.id) !== agent.id) return false;
  return (
    budgetState(budget.used, budget.total, budget.warningFraction ?? DEFAULT_WARNING_FRACTION) ===
    "warning"
  );
}

export interface SwarmAttentionInput {
  snapshot: ProjectSnapshot;
  policy: StalePolicy;
  now: Date;
  /** Unclaimed, unblocked, ready item count (what an idle agent could take). */
  readyCount: number;
  /**
   * One page of rows; omitted, every row in full (the dashboard shows the whole fleet).
   * `summary` rows leave out `detail` and `next`: their group's summary and bulk call cover them.
   */
  page?: { limit: number; cursor?: string; view?: ListView };
}

/**
 * Which agents need a decision, by the one health rule shared with swarm status and the
 * insights: one row per agent, most urgent first, paged; the same rows collapsed into one
 * group per reason with a single bulk next call. Healthy agents are counted, not listed.
 */
export function buildSwarmAttention(input: SwarmAttentionInput): {
  fleet: AgentHealthCounts;
  healthy: number;
  groups: SwarmAttentionGroup[];
  attention: SwarmAttention["attention"];
} {
  const { snapshot, policy, now, readyCount } = input;
  const projectArg = snapshot.meta.projectId;
  const fleet = classifySnapshotFleet(snapshot, policy, now);
  const rows: Row[] = [];

  for (const { agent, health } of fleet.agents) {
    const row = rowFor(agent, health, projectArg, readyCount);
    if (row) rows.push(row);
  }
  rows.sort(
    (a, b) =>
      a.rank - b.rank ||
      (b.row.sinceMinutes ?? 0) - (a.row.sinceMinutes ?? 0) ||
      a.row.agentId.localeCompare(b.row.agentId)
  );

  const view = input.page?.view ?? "detail";
  const all = rows.map(({ row }) => {
    if (view === "detail") return row;
    const { next: _next, detail: _detail, ...summary } = row;
    return summary;
  });
  const groups = groupRows(rows, projectArg, readyCount);
  const attention = {
    ...(all.length === 0
      ? pageOfArray(all, { limit: 1 })
      : pageOfArray(all, { limit: input.page?.limit ?? all.length, cursor: input.page?.cursor })),
    view,
  };
  return { fleet: fleet.counts, healthy: fleet.agents.length - rows.length, groups, attention };
}

function rowFor(
  agent: SnapshotAgent,
  health: AgentHealth,
  projectId: string,
  readyCount: number
): Row | undefined {
  const taskNumber =
    agent.currentTaskId !== undefined && /^\d+$/.test(agent.currentTaskId)
      ? Number(agent.currentTaskId)
      : undefined;
  const base = { agentId: agent.id };
  const rank = healthSeverityRank(health);

  switch (health.state) {
    case "exhausted": {
      const owner = agent.budget?.ownerId ?? agent.id;
      const own = owner === agent.id;
      const budget = agent.budget;
      return {
        health,
        rank,
        row: {
          ...base,
          reason: "budget_exhausted",
          detail:
            own && budget
              ? `${budget.used} of ${budget.total} tokens used (${budgetPercent(agent)}%); the agent is stopped.`
              : own
                ? "The agent is stopped on its budget."
                : "The agent is stopped on its budget owner's exhausted budget.",
          next: [
            {
              tool: "agent_manage",
              args: { action: "get_budget", agentId: owner },
              effect: "read",
              reason: own
                ? "Review spend, then raise the budget with set_budget or reassign the work."
                : "Inspect the owning agent's budget.",
            },
          ],
        },
      };
    }
    case "stale": {
      const silent = health.silentMinutes;
      return {
        health,
        rank,
        row: {
          ...base,
          reason: "stale",
          detail:
            silent === undefined
              ? `Holds a task but never sent a heartbeat (limit ${health.staleLimitMinutes} min).`
              : `No heartbeat for ${silent} min (limit ${health.staleLimitMinutes}${agent.role ? ` for ${agent.role}` : ""}).`,
          ...(silent === undefined ? {} : { sinceMinutes: silent }),
          next: staleBulkNext([{ id: agent.id, health }]),
        },
      };
    }
    case "blocked":
      return {
        health,
        rank,
        row: {
          ...base,
          reason: "blocked",
          detail:
            taskNumber !== undefined
              ? `Blocked on ${issueRef(taskNumber)}.`
              : "Reported blocked without a current task.",
          next: [
            taskNumber !== undefined
              ? {
                  tool: "manage_issues",
                  args: { action: "get", issueId: String(taskNumber) },
                  effect: "read",
                  reason: "Read the issue and its blockers to unblock the agent.",
                }
              : {
                  tool: "agent_manage",
                  args: { action: "get_activity", staleAfterMinutes: health.staleLimitMinutes },
                  effect: "read",
                  reason: "See what the blocked agent last did.",
                },
          ],
        },
      };
    case "working":
    case "idle":
      if (budgetWarning(agent)) {
        return {
          health,
          rank: rank + 0.5,
          row: {
            ...base,
            reason: "budget_warning",
            detail: `${agent.budget?.used} of ${agent.budget?.total} tokens used (${budgetPercent(agent)}%).`,
            next: [
              {
                tool: "agent_manage",
                args: { action: "get_budget", agentId: agent.id },
                effect: "read",
                reason: "Review burn before the agent is stopped.",
              },
            ],
          },
        };
      }
      if (health.state === "idle" && readyCount > 0) {
        return {
          health,
          rank,
          row: {
            ...base,
            reason: "idle_with_work_available",
            detail: `Idle while ${countOf(readyCount, "unclaimed ready item")} ${plural(readyCount, "waits", "wait")}.`,
            next: [
              {
                tool: "agent_work",
                args: {
                  action: "checkout_task",
                  agentId: agent.id,
                  projectId,
                  strategy: "highest_priority",
                },
                effect: "write",
                reason: "Hand the idle agent the highest-priority ready task.",
              },
            ],
          },
        };
      }
      return undefined;
    case "offline":
      return undefined;
  }
}

function groupRows(rows: readonly Row[], projectId: string, readyCount: number) {
  const groups: SwarmAttentionGroup[] = [];
  for (const reason of REASON_ORDER) {
    const members = rows.filter((r) => r.row.reason === reason);
    const first = members[0];
    if (first === undefined) continue;
    const count = members.length;
    const agents = (n: number) => countOf(n, "agent");
    let summary: string;
    let next: NextAction[];
    switch (reason) {
      case "budget_exhausted":
        summary = `${agents(count)} out of budget.`;
        next = [
          {
            tool: "agent_manage",
            args: { action: "fleet_budget", projectId },
            effect: "read",
            reason: "Review spend per owner, then raise with set_budget",
          },
        ];
        break;
      case "stale": {
        const stale: ClassifiedAgent[] = members.map((m) => ({
          id: m.row.agentId,
          health: m.health,
        }));
        const oldest = Math.max(...members.map((m) => m.row.sinceMinutes ?? 0));
        summary = `${agents(count)} silent${oldest > 0 ? ` (oldest ${oldest} min)` : ""}.`;
        next = staleBulkNext(stale);
        break;
      }
      case "blocked":
        summary = `${agents(count)} reported blocked.`;
        next = first.row.next ?? [];
        break;
      case "budget_warning":
        summary = `${agents(count)} near their token budget.`;
        next = [
          {
            tool: "agent_manage",
            args: { action: "fleet_budget", projectId },
            effect: "read",
            reason: "Review burn before agents stop",
          },
        ];
        break;
      case "idle_with_work_available":
        summary = `${agents(count)} idle, ${countOf(readyCount, "ready item")} unclaimed.`;
        next = [
          {
            tool: "agent_manage",
            args: { action: "smart_assign", projectId, dryRun: true },
            effect: "write",
            reason: "Preview assigning the ready work",
          },
        ];
        break;
    }
    groups.push({
      reason,
      count,
      summary,
      examples: members.slice(0, EXAMPLES_PER_GROUP).map((m) => m.row.agentId),
      next,
    });
  }
  return groups;
}
