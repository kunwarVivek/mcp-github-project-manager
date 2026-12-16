import {
  assessMilestoneHealth,
  type MilestoneHealth,
  type MilestoneHealthBrief,
} from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import type { ProjectSnapshot, SnapshotMilestone } from "../../domain/insights/snapshot";
import { countOf } from "../../domain/text";
import { MS_PER_DAY, snapshotCaveats } from "./helpers";
import { envelope, requireMilestone, VERDICT_RANK } from "./shared";
import type { BriefDeps } from "./types";

/**
 * Forecast per milestone: remaining scope over the milestone's own closing rate
 * (last `throughputWindowDays`) against its due date. With no `milestone`, every
 * open milestone is judged, worst first. `milestone` is a number or a title.
 */
export async function milestoneHealth(
  deps: BriefDeps,
  projectId: string,
  milestone?: number | string
): Promise<MilestoneHealthBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const targets =
    milestone === undefined
      ? snapshot.milestones.filter((m) => m.state === "open")
      : [requireMilestone(snapshot, milestone)];

  const judged = targets.map((m) => judgeMilestone(deps, snapshot, m, now));
  judged.sort(
    (a, b) =>
      VERDICT_RANK[a.verdict] - VERDICT_RANK[b.verdict] ||
      (a.milestone.dueOn ?? "9").localeCompare(b.milestone.dueOn ?? "9")
  );

  const caveats = snapshotCaveats(snapshot);
  if (snapshot.meta.truncation.items) {
    caveats.push(
      "Throughput is measured on a capped item list and is a lower bound; verdicts may be too pessimistic."
    );
  }
  if (milestone === undefined && judged.length === 0) {
    caveats.push("No open milestones to judge.");
  }
  return {
    ...envelope(
      snapshot,
      now,
      caveats,
      judged.flatMap((m) => m.nextActions)
    ),
    milestones: judged,
    windowDays: deps.windowDays,
  };
}

export function judgeMilestone(
  deps: Pick<BriefDeps, "windowDays">,
  snapshot: ProjectSnapshot,
  m: SnapshotMilestone,
  now: Date
): MilestoneHealth & { nextActions: NextAction[] } {
  const windowStart = now.getTime() - deps.windowDays * MS_PER_DAY;
  const own = snapshot.items.filter((i) => i.milestoneNumber === m.number);
  const closedInWindow = own.filter(
    (i) => i.closedAt !== undefined && Date.parse(i.closedAt) >= windowStart
  ).length;
  // No loaded items for the milestone = no evidence, not "zero throughput".
  const throughputPerDay = own.length === 0 ? undefined : closedInWindow / deps.windowDays;
  const health = assessMilestoneHealth({
    milestone: {
      number: m.number,
      title: m.title,
      ...(m.dueOn !== undefined ? { dueOn: m.dueOn } : {}),
    },
    open: m.openIssues,
    closed: m.closedIssues,
    ...(throughputPerDay !== undefined ? { throughputPerDay } : {}),
    now,
  });
  if (throughputPerDay !== undefined && snapshot.meta.truncation.items) {
    health.throughputLowerBound = true;
  }
  const id = String(m.number);
  const nextActions: NextAction[] = [];
  if (health.verdict === "off_track" || health.verdict === "at_risk") {
    nextActions.push({
      tool: "analytics",
      args: { action: "critical_path", projectId: snapshot.meta.projectId },
      effect: "read",
      reason: `${health.rationale} Trace the chain holding the ${countOf(health.progress.open, "open item")} to decide what to cut, reassign or unblock.`,
    });
  } else if (health.verdict === "done") {
    nextActions.push({
      tool: "manage_milestones",
      args: { action: "update", milestoneId: id, state: "closed" },
      effect: "write",
      reason: `Every item in "${m.title}" is closed; close the milestone.`,
    });
  } else if (health.verdict === "unknown") {
    nextActions.push({
      tool: "manage_milestones",
      args: { action: "get_metrics", milestoneId: id },
      effect: "read",
      reason: `${health.rationale} Inspect the milestone metrics before committing to a date.`,
    });
  }
  return { ...health, nextActions };
}
