import {
  buildCapacity,
  type CapacityBrief,
  type CapacityDemand,
  type CapacitySupply,
  type IssueRef,
} from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import { classifySnapshotAgent } from "../../domain/insights/fleet-health";
import type { SnapshotItem } from "../../domain/insights/snapshot";
import { countOf, plural } from "../../domain/text";
import { priorityRank, readyWork, sizeOf, snapshotCaveats } from "./helpers";
import { envelope, LIST_CAP } from "./shared";
import type { BriefDeps } from "./types";

const UNPRIORITIZED = "unprioritized";
const UNASSIGNABLE_CAP = 10;

const refOf = (item: SnapshotItem): IssueRef => ({
  number: item.number,
  title: item.title,
  url: item.url,
});

function demandOf(ready: readonly SnapshotItem[]): CapacityDemand[] {
  const groups = new Map<string, SnapshotItem[]>();
  for (const item of ready) {
    const key = item.priority?.trim() || UNPRIORITIZED;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups]
    .sort((a, b) => priorityRank(a[0]) - priorityRank(b[0]) || a[0].localeCompare(b[0]))
    .map(([priority, items]) => {
      const sizes = items
        .map((i) => sizeOf(i, "points"))
        .filter((s): s is number => s !== undefined);
      return {
        priority,
        readyCount: items.length,
        ...(sizes.length > 0 ? { points: sizes.reduce((a, b) => a + b, 0) } : {}),
        labels: [...new Set(items.flatMap((i) => i.labels))].sort(),
      };
    });
}

/**
 * Ready unclaimed work (demand) against idle agents (supply). Capabilities are not part of the
 * snapshot, so fit is judged by availability only and the brief says so.
 */
export async function capacityBrief(deps: BriefDeps, projectId: string): Promise<CapacityBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const policy = await deps.stalePolicy();
  const ready = readyWork(snapshot.items);
  const demand = demandOf(ready);

  const idleByRole = new Map<string, string[]>();
  for (const agent of snapshot.agents) {
    if (classifySnapshotAgent(agent, snapshot, policy, now).state !== "idle") continue;
    const role = agent.role ?? "unassigned";
    idleByRole.set(role, [...(idleByRole.get(role) ?? []), agent.id]);
  }
  const supply: CapacitySupply[] = [...idleByRole]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([role, agentIds]) => ({
      role,
      idleAgents: agentIds.length,
      agentIds: agentIds.sort(),
      capabilities: [],
    }));
  const idle = supply.reduce((n, s) => n + s.idleAgents, 0);

  // Capabilities are unknown, so the domain's label-coverage gaps would be false: derive gaps
  // from counts only, keep the labels on the demand rows for the reader.
  const built = buildCapacity({
    demand: demand.map((d) => ({ ...d, labels: [] })),
    supply,
    unassignable: idle === 0 ? ready.slice(0, UNASSIGNABLE_CAP).map(refOf) : [],
  });
  const gaps = [...built.gaps];
  if (idle === 0) {
    for (const d of demand.filter((x) => priorityRank(x.priority) <= 1)) {
      gaps.push(
        `${countOf(d.readyCount, `${d.priority} item`)} ready and no idle agent: decide whether to register a worker or free one.`
      );
    }
  }

  const caveats = snapshotCaveats(snapshot);
  caveats.push(
    "Agent capabilities are not in the project snapshot, so demand is matched to supply by availability and role only; label fit is not judged."
  );
  if (ready.length > UNASSIGNABLE_CAP && idle === 0) {
    caveats.push(
      `Unassignable list shows ${UNASSIGNABLE_CAP} of ${ready.length} ready items (most urgent first).`
    );
  }

  const nextActions: NextAction[] = [];
  if (ready.length > 0 && idle > 0) {
    nextActions.push({
      tool: "agent_manage",
      args: { action: "smart_assign", projectId, dryRun: true },
      effect: "write",
      reason: `Preview matching ${countOf(idle, "idle agent")} to ${countOf(ready.length, "ready item")}.`,
    });
  } else if (ready.length > 0) {
    nextActions.push({
      tool: "agent_manage",
      args: { action: "attention", projectId },
      effect: "read",
      reason: `${countOf(ready.length, "ready item")} ${plural(ready.length, "waits", "wait")} and nobody is idle: see which agents are stale or blocked.`,
    });
  }
  return {
    ...envelope(snapshot, now, caveats, nextActions.slice(0, LIST_CAP)),
    ...built,
    gaps,
    demand,
  };
}
