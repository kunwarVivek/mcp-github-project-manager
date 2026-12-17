import { assessSprintHealth, type SprintHealth, type SprintHealthBrief } from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import type {
  ProjectSnapshot,
  SnapshotItem,
  SnapshotIteration,
} from "../../domain/insights/snapshot";
import { dayStart, issueRef, MS_PER_DAY, priorityRank, sizeOf, snapshotCaveats } from "./helpers";
import { envelope, requireIteration } from "./shared";
import { GROUP_CAP, groupSprintItems } from "./sprint-groups";
import type { BriefDeps } from "./types";

/** add_issues takes at most 200 issues per call. */
const CARRY_OVER_CAP = 200;

/** Burndown verdict for `sprintId`, or the iteration running now. */
export async function sprintHealth(
  deps: BriefDeps,
  projectId: string,
  sprintId?: string
): Promise<SprintHealthBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const iteration = requireIteration(snapshot, now, sprintId);
  const { health, items, size } = measureSprint(snapshot, iteration, now);

  const caveats = snapshotCaveats(snapshot);
  caveats.push(
    "Scope removed mid-sprint cannot be derived from a point-in-time read, so it is not reported. `scopeAdded` counts items created after the sprint started; items moved in from elsewhere are not seen."
  );
  const grouped = groupSprintItems(snapshot, items, now);
  if (grouped.omitted > 0) {
    caveats.push(
      `Each group lists its ${GROUP_CAP} longest-waiting items; ${grouped.omitted} more are not shown.`
    );
  }
  if (items.some((i) => i.state === "open" && i.statusEnteredAt === undefined)) {
    caveats.push(
      "Ages count from the last update where the item has no `Status Entered At` stamp; a comment resets them."
    );
  }
  if (snapshot.meta.truncation.items) {
    caveats.push("Sprint scope is measured on a capped item list; the sprint may be larger.");
  }
  let goal: string | undefined;
  if (deps.sprintGoal) {
    try {
      goal = await deps.sprintGoal(iteration.id, projectId);
    } catch (error) {
      caveats.push(
        `The sprint goal could not be read: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  return {
    ...envelope(
      snapshot,
      now,
      caveats,
      sprintNextActions(snapshot, health, items, size, now.getTime())
    ),
    health: {
      ...health,
      ...(goal ? { goal } : {}),
      groups: grouped.groups,
      blockedByCause: grouped.blockedByCause,
    },
  };
}

function sprintNextActions(
  snapshot: ProjectSnapshot,
  health: SprintHealth,
  items: SnapshotItem[],
  size: (i: SnapshotItem) => number,
  nowMs: number
): NextAction[] {
  const base = { projectId: snapshot.meta.projectId, sprintId: health.sprint.id };
  if (health.verdict === "on_track" || health.verdict === "done") return [];
  const actions: NextAction[] = [
    {
      tool: "manage_sprints",
      args: { action: "get_metrics", ...base },
      effect: "read",
      reason: health.rationale,
    },
  ];
  if (nowMs >= Date.parse(health.sprint.endsAt)) {
    // The sprint is over: cutting scope cannot land it; the open work moves to the next sprint.
    const next = snapshot.iterations
      .filter((i) => dayStart(i.startDate) >= Date.parse(health.sprint.endsAt))
      .sort((a, b) => dayStart(a.startDate) - dayStart(b.startDate))[0];
    const open = items.filter((i) => i.state === "open").slice(0, CARRY_OVER_CAP);
    if (next !== undefined && open.length > 0) {
      actions.push({
        tool: "manage_sprints",
        args: {
          action: "add_issues",
          projectId: snapshot.meta.projectId,
          sprintId: next.id,
          issueIds: open.map((i) => String(i.number)),
        },
        effect: "write",
        reason: `${health.sprint.id} has ended with ${open.length} open ${open.length === 1 ? "item" : "items"}; carrying ${open
          .map((i) => issueRef(i.number))
          .join(", ")} over to ${next.title}.`,
      });
    }
    return actions;
  }
  if (health.projectedSpill > 0) {
    // Least urgent open, unstarted work first: that is what to cut to land the sprint.
    const cuttable = items
      .filter((i) => i.state === "open" && i.claimedBy === undefined)
      .sort((a, b) => priorityRank(b.priority) - priorityRank(a.priority) || b.number - a.number);
    const cut: SnapshotItem[] = [];
    let covered = 0;
    for (const item of cuttable) {
      if (covered >= health.projectedSpill) break;
      cut.push(item);
      covered += size(item);
    }
    if (cut.length > 0) {
      actions.push({
        tool: "manage_sprints",
        args: { action: "remove_issues", ...base, issueIds: cut.map((i) => String(i.number)) },
        effect: "write",
        reason: `~${health.projectedSpill} ${health.unit} will spill; moving ${cut
          .map((i) => issueRef(i.number))
          .join(", ")} out (lowest priority, unclaimed) covers it.`,
      });
    }
  }
  return actions;
}

/** Sprint health plus the scope items and sizing it was measured with. */
export function measureSprint(
  snapshot: ProjectSnapshot,
  iteration: SnapshotIteration,
  now: Date
): { health: SprintHealth; items: SnapshotItem[]; size: (i: SnapshotItem) => number } {
  const start = dayStart(iteration.startDate);
  const items = snapshot.items.filter((i) => i.sprint?.iterationId === iteration.id);
  const points = items.length > 0 && items.every((i) => (i.points ?? i.estimate) !== undefined);
  const size = (i: SnapshotItem) => (points ? (sizeOf(i, "points") ?? 0) : 1);
  const sum = (list: SnapshotItem[]) => list.reduce((s, i) => s + size(i), 0);
  const health = assessSprintHealth({
    sprint: {
      id: iteration.id,
      title: iteration.title,
      startsAt: new Date(start).toISOString(),
      endsAt: new Date(start + iteration.durationDays * MS_PER_DAY).toISOString(),
    },
    unit: points ? "points" : "items",
    scope: sum(items),
    completed: sum(items.filter((i) => i.state === "closed")),
    scopeAdded: sum(items.filter((i) => Date.parse(i.createdAt) > start)),
    now,
  });
  return { health, items, size };
}
