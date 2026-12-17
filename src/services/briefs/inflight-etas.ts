import {
  type AgentEta,
  type EtaBasis,
  type EtaPace,
  type InflightEta,
  type InflightEtasBrief,
  percentile,
} from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import type { SnapshotItem } from "../../domain/insights/snapshot";
import { countOf, plural } from "../../domain/text";
import { isInReview, MS_PER_DAY, snapshotCaveats } from "./helpers";
import { envelope, LIST_CAP, ownerOf, refOfItem } from "./shared";
import type { BriefDeps } from "./types";

const MS_PER_HOUR = 3_600_000;
const ITEM_CAP = 20;

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Open work somebody holds and is working on: claimed, not waiting for a verdict. */
function inFlight(item: SnapshotItem): boolean {
  return item.state === "open" && item.claimedBy !== undefined && !isInReview(item);
}

function isBlocked(item: SnapshotItem): boolean {
  return item.agentStatus === "blocked" || item.blockedBy.some((b) => b.state === "open");
}

/**
 * Expected finish of in-flight work, from how long recently closed work took (claim to close).
 * An item still inside the typical time (p50) is expected at its claim time plus the p50; one past
 * it is expected at the claim time plus the p85; one past the slow tail gets no date, because no
 * honest one exists. Blocked work gets none either: its clock is not the problem. With fewer
 * closed items than the `cycleTimeMinSamples` threshold nothing is estimated and the brief says so.
 */
export async function inflightEtasBrief(
  deps: BriefDeps,
  projectId: string
): Promise<InflightEtasBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const { effective: t } = await deps.thresholds();
  const caveats = snapshotCaveats(snapshot);
  const since = now.getTime() - t.cycleTimeWindowDays * MS_PER_DAY;

  const cycleHours = snapshot.items
    .filter(
      (i) =>
        i.state === "closed" &&
        (i.startedAt ?? i.claimedAt) !== undefined &&
        i.closedAt !== undefined &&
        Date.parse(i.closedAt) >= since &&
        Date.parse(i.closedAt) >= Date.parse((i.startedAt ?? i.claimedAt) as string)
    )
    .map(
      (i) =>
        (Date.parse(i.closedAt as string) - Date.parse((i.startedAt ?? i.claimedAt) as string)) /
        MS_PER_HOUR
    );

  let basis: EtaBasis | undefined;
  if (cycleHours.length >= t.cycleTimeMinSamples) {
    basis = {
      sampleSize: cycleHours.length,
      windowDays: t.cycleTimeWindowDays,
      p50Hours: round1(percentile(cycleHours, 50) as number),
      p85Hours: round1(percentile(cycleHours, 85) as number),
    };
  } else {
    caveats.push(
      `${countOf(cycleHours.length, "item")} ${plural(cycleHours.length, "was", "were")} claimed and closed in the last ${t.cycleTimeWindowDays} days; at least ${t.cycleTimeMinSamples} are needed to estimate, so no finish times are given.`
    );
  }
  caveats.push(
    "Cycle time runs from the first claim to close, review included. An item without a recorded first claim (it was claimed before `agent_started_at` existed) is measured from its claim time, which a review hand-over rewrites, so those estimates lean early."
  );

  const flying = snapshot.items.filter(inFlight);
  const owners = new Map<number, string | undefined>();
  const items: InflightEta[] = flying.map((item) => {
    owners.set(item.number, ownerOf(item));
    const startedAt = (item.startedAt ??
      item.claimedAt ??
      item.statusEnteredAt ??
      item.updatedAt) as string;
    const startMs = Date.parse(startedAt);
    const spent = Math.max(0, now.getTime() - startMs) / MS_PER_HOUR;
    const base = { task: refOfItem(item), startedAt, spentHours: round1(spent) };
    if (isBlocked(item)) return { ...base, pace: "blocked" as const };
    if (basis === undefined) return { ...base, pace: "unknown" as const };
    const slowTailAt = new Date(startMs + basis.p85Hours * MS_PER_HOUR).toISOString();
    const pace: EtaPace =
      spent <= basis.p50Hours
        ? "on_pace"
        : spent <= basis.p85Hours
          ? "past_typical"
          : "past_slow_tail";
    const expectedAt =
      pace === "on_pace"
        ? new Date(startMs + basis.p50Hours * MS_PER_HOUR).toISOString()
        : pace === "past_typical"
          ? slowTailAt
          : undefined;
    return { ...base, pace, ...(expectedAt === undefined ? {} : { expectedAt }), slowTailAt };
  });
  items.sort((a, b) => b.spentHours - a.spentHours || a.task.number - b.task.number);

  const byAgent = new Map<string, InflightEta[]>();
  for (const eta of items) {
    const owner = owners.get(eta.task.number);
    if (owner === undefined) continue;
    byAgent.set(owner, [...(byAgent.get(owner) ?? []), eta]);
  }
  const agents: AgentEta[] = [...byAgent]
    .map(([agentId, list]) => {
      const dates = list.flatMap((e) => (e.expectedAt === undefined ? [] : [e.expectedAt])).sort();
      return {
        agentId,
        items: list.length,
        pastTypical: list.filter((e) => e.pace === "past_typical" || e.pace === "past_slow_tail")
          .length,
        ...(dates.length > 0 ? { firstDoneAt: dates[0], allDoneAt: dates[dates.length - 1] } : {}),
      };
    })
    .sort(
      (a, b) =>
        b.pastTypical - a.pastTypical || b.items - a.items || a.agentId.localeCompare(b.agentId)
    );

  const nextActions: NextAction[] = [];
  const late = items.filter((e) => e.pace === "past_slow_tail");
  if (late.length > 0) {
    nextActions.push({
      tool: "agent_manage",
      args: { action: "attention", projectId },
      effect: "read",
      reason: `${countOf(late.length, "item")} ${plural(late.length, "is", "are")} past the slow tail of recent cycle times: see which holders are stuck or silent.`,
    });
  }
  return {
    ...envelope(snapshot, now, caveats, nextActions.slice(0, LIST_CAP)),
    ...(basis === undefined ? {} : { basis }),
    items: items.slice(0, ITEM_CAP),
    total: items.length,
    agents,
  };
}
