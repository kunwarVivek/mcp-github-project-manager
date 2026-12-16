import { type BottlenecksBrief, type StageItem, timeInStage } from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import { reviewWaitingSince, type SnapshotItem } from "../../domain/insights/snapshot";
import { countOf, plural } from "../../domain/text";
import { isInReview, MS_PER_DAY, snapshotCaveats } from "./helpers";
import { envelope } from "./shared";
import type { BriefDeps } from "./types";

const DEFAULT_DAYS = 14;

type Stage = "backlog" | "in_progress" | "review" | "blocked" | "done";

interface Trace {
  transitions: StageItem["transitions"];
  /** The current stage had to fall back to a coarser timestamp. */
  approximate?: boolean;
  /** An open, unreviewed item had no `Status Entered At` stamp: the entry time it was given instead. */
  fallback?: "claimedAt" | "createdAt";
}

/**
 * The stages an item passed through, from the timestamps the project keeps. Review hand-over
 * overwrites the claim time, so an item first seen in review has no known backlog or work time:
 * only the stages with a trustworthy entry time are emitted. `undefined` = nothing usable.
 *
 * Entry time of the current stage: the `Status Entered At` stamp. Without it, review falls back to
 * the hand-over time, then the last update (a comment moves it); in progress to the claim time
 * (the true entry while a claim exists); backlog to the creation time. A fallback is named in the
 * brief's caveats.
 */
function traceOf(item: SnapshotItem): Trace | undefined {
  const at = (status: Stage, enteredAt: string | undefined) =>
    enteredAt === undefined ? [] : [{ status, enteredAt }];
  const claimed = item.claimedBy !== undefined ? item.claimedAt : undefined;
  const earlier = [...at("backlog", item.createdAt), ...at("in_progress", claimed)];

  if (item.state === "closed") {
    if (claimed === undefined) return undefined;
    return { transitions: [...earlier, ...at("done", item.closedAt)] };
  }
  if (isInReview(item)) {
    const entered = item.statusEnteredAt ?? item.reviewRequestedAt;
    return {
      transitions: at("review", entered ?? reviewWaitingSince(item)),
      ...(entered === undefined ? { approximate: true } : {}),
    };
  }
  if (item.agentStatus === "blocked" && item.statusEnteredAt !== undefined) {
    return { transitions: at("blocked", item.statusEnteredAt) };
  }
  if (item.claimedBy !== undefined) {
    if (claimed === undefined && item.statusEnteredAt === undefined) return undefined;
    return {
      transitions: [
        ...at("backlog", item.createdAt),
        ...at("in_progress", item.statusEnteredAt ?? claimed),
      ],
      ...(item.statusEnteredAt === undefined ? { fallback: "claimedAt" as const } : {}),
    };
  }
  return {
    transitions: at("backlog", item.statusEnteredAt ?? item.createdAt),
    ...(item.statusEnteredAt === undefined ? { fallback: "createdAt" as const } : {}),
  };
}

/** Where work waits longest: p50/p85 dwell per stage and the share of work sent back for rework. */
export async function bottlenecksBrief(
  deps: BriefDeps,
  projectId: string
): Promise<BottlenecksBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const days = deps.windowDays > 0 ? deps.windowDays : DEFAULT_DAYS;
  const since = now.getTime() - days * MS_PER_DAY;
  const caveats = snapshotCaveats(snapshot);

  const considered = snapshot.items.filter(
    (i) => i.state === "open" || (i.closedAt !== undefined && Date.parse(i.closedAt) >= since)
  );
  const stageItems: StageItem[] = [];
  let untraceable = 0;
  let approximate = 0;
  const fallbacks = { claimedAt: 0, createdAt: 0 };
  for (const item of considered) {
    const trace = traceOf(item);
    if (trace === undefined || trace.transitions.length === 0) {
      untraceable += 1;
      continue;
    }
    if (trace.approximate) approximate += 1;
    if (trace.fallback !== undefined) fallbacks[trace.fallback] += 1;
    stageItems.push({ id: String(item.number), transitions: trace.transitions });
  }
  const result = timeInStage(stageItems, now);

  // Rework: of the work that reached review (closed, awaiting review or bounced), how much was bounced.
  const reachedReview = considered.filter(
    (i) => i.state === "closed" || isInReview(i) || i.rejectionCount > 0
  );
  const rework = reachedReview.filter((i) => i.rejectionCount > 0).length;
  const reworkRate = reachedReview.length > 0 ? rework / reachedReview.length : undefined;

  if (untraceable > 0) {
    caveats.push(
      `${countOf(untraceable, "item")} ${plural(untraceable, "has", "have")} no usable stage timestamps (closed without a recorded claim, or claimed before claim times were kept) and ${plural(untraceable, "is", "are")} left out.`
    );
  }
  if (approximate > 0) {
    caveats.push(
      `${countOf(approximate, "item")} in review ${plural(approximate, "has", "have")} no hand-over time: time in review counts from the last update.`
    );
  }
  if (fallbacks.claimedAt > 0) {
    caveats.push(
      `${countOf(fallbacks.claimedAt, "item")} in progress ${plural(fallbacks.claimedAt, "has", "have")} no \`Status Entered At\` stamp: time in progress counts from the claim time.`
    );
  }
  if (fallbacks.createdAt > 0) {
    caveats.push(
      `${countOf(fallbacks.createdAt, "item")} in the backlog ${plural(fallbacks.createdAt, "has", "have")} no \`Status Entered At\` stamp: time in backlog counts from creation.`
    );
  }
  if (result.stages.length === 0) caveats.push("No stage durations could be measured.");
  caveats.push(
    `Closed work is measured over the last ${days} days; open work is measured to now, so long waits still in progress raise the percentiles. Rework counts every rejection on in-review items; closed items count rejections in their 10 most recent comments (a lower bound).`
  );

  const nextActions: NextAction[] = [];
  const worst = result.worstStage;
  if (worst !== undefined) {
    nextActions.push({
      tool: "agent_manage",
      args: { action: "attention", projectId },
      effect: "read",
      reason: `Work waits longest in ${worst.status} (p85 ${worst.p85Hours}h over ${countOf(worst.count, "item")}): see which agents or reviews are holding it.`,
    });
  }
  return {
    ...envelope(snapshot, now, caveats, nextActions),
    stages: result.stages,
    ...(worst === undefined ? {} : { worstStage: worst }),
    ...(reworkRate === undefined ? {} : { reworkRate }),
  };
}
