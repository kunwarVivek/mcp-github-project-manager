import {
  type BlockedByEdge,
  type CriticalPathBrief,
  criticalPath,
  type IssueRef,
} from "../../domain/briefs";
import type { ProjectSnapshot, SnapshotItem } from "../../domain/insights/snapshot";
import { countOf } from "../../domain/text";
import { MS_PER_DAY, sizeOf, snapshotCaveats } from "./helpers";
import { envelope } from "./shared";
import type { BriefDeps } from "./types";

const DEFAULT_DAYS = 14;
const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * The longest estimate-weighted chain of open work over blocked-by links, and how much room it
 * leaves before the tightest milestone it feeds. Slack needs a measured velocity; without one the
 * brief says so instead of guessing.
 */
export async function criticalPathBrief(
  deps: BriefDeps,
  projectId: string
): Promise<CriticalPathBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const caveats = snapshotCaveats(snapshot);
  const open = snapshot.items.filter((i) => i.state === "open");
  const byNumber = new Map(open.map((i) => [i.number, i]));
  const ref = (number: number): IssueRef => {
    const item = byNumber.get(number);
    return {
      number,
      title: item?.title ?? `Issue #${number}`,
      url:
        item?.url ??
        `https://github.com/${snapshot.meta.repo.owner}/${snapshot.meta.repo.repo}/issues/${number}`,
    };
  };

  const edges: BlockedByEdge[] = open.flatMap((i) =>
    i.blockedBy
      .filter((b) => b.state === "open")
      .map((b) => ({ blocker: String(b.number), blocked: String(i.number) }))
  );
  const sized = open.some((i) => sizeOf(i, "points") !== undefined);
  const unit = sized ? "points" : "items";
  const result = criticalPath(
    open.map((i) => {
      const size = sizeOf(i, "points");
      return { id: String(i.number), ...(sized && size !== undefined ? { estimate: size } : {}) };
    }),
    edges
  );
  const path = result.path.map((id) => ref(Number(id)));
  // `unestimated` only means something when estimates are in use.
  const unestimated = sized ? result.unestimated.map((id) => ref(Number(id))) : [];
  const cycles = result.cycles.map((c) => c.map((id) => ref(Number(id))));

  let slackDays: number | undefined;
  if (path.length === 0) {
    caveats.push(
      cycles.length > 0
        ? "Every blocked item sits in a dependency cycle, so there is no path."
        : "No open work to trace."
    );
  } else {
    slackDays = slackOf(
      snapshot,
      open,
      path,
      result.totalEstimate,
      unit,
      deps.windowDays,
      now,
      caveats
    );
  }
  if (unestimated.length > 0) {
    caveats.push(
      `${countOf(unestimated.length, "item")} on the project carry no estimate and count as 1 point.`
    );
  }
  if (cycles.length > 0) {
    caveats.push(
      `${countOf(cycles.length, "dependency cycle")} found; their items cannot finish and are left out of the path.`
    );
  }
  if (!sized && path.length > 0) {
    caveats.push("No open item has points or an estimate: the path is weighted by item count.");
  }

  return {
    ...envelope(snapshot, now, caveats, []),
    path,
    totalEstimate: result.totalEstimate,
    unit,
    ...(slackDays === undefined ? {} : { slackDays }),
    cycles,
    unestimated,
  };
}

/** Days between the path's projected finish and the tightest due date it feeds; negative = late. */
function slackOf(
  snapshot: ProjectSnapshot,
  open: readonly SnapshotItem[],
  path: readonly IssueRef[],
  totalEstimate: number,
  unit: "items" | "points",
  windowDays: number,
  now: Date,
  caveats: string[]
): number | undefined {
  const onPath = new Set(path.map((p) => p.number));
  const milestones = new Map(snapshot.milestones.map((m) => [m.number, m]));
  const dues = open
    .filter((i) => onPath.has(i.number) && i.milestoneNumber !== undefined)
    .map((i) => milestones.get(i.milestoneNumber as number)?.dueOn)
    .filter((d): d is string => d !== undefined)
    .map((d) => Date.parse(d));
  if (dues.length === 0) {
    caveats.push(
      "No item on the path belongs to a milestone with a due date, so no slack is computed."
    );
    return undefined;
  }
  const days = windowDays > 0 ? windowDays : DEFAULT_DAYS;
  const since = now.getTime() - days * MS_PER_DAY;
  const done = snapshot.items.filter(
    (i) => i.state === "closed" && i.closedAt !== undefined && Date.parse(i.closedAt) >= since
  );
  const delivered =
    unit === "items" ? done.length : done.reduce((n, i) => n + (sizeOf(i, "points") ?? 0), 0);
  if (delivered <= 0) {
    caveats.push(
      `Nothing was ${unit === "items" ? "closed" : "delivered in points"} in the last ${days} days, so velocity is unknown and no slack is computed.`
    );
    return undefined;
  }
  const perDay = delivered / days;
  const finish = now.getTime() + (totalEstimate / perDay) * MS_PER_DAY;
  caveats.push(
    `Slack assumes the path is worked at the ${days}-day average of ${round1(perDay)} ${unit} per day, one item at a time.`
  );
  return round1((Math.min(...dues) - finish) / MS_PER_DAY);
}
