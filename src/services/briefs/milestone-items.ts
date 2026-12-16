import type { MilestoneItemsBrief, SprintBriefItem } from "../../domain/briefs";
import { orderedSeries } from "../../domain/history";
import { countOf } from "../../domain/text";
import { snapshotCaveats } from "./helpers";
import { envelope, hoursSince, ownerOf, requireMilestone } from "./shared";
import { GROUP_CAP, groupSprintItems } from "./sprint-groups";
import type { BriefDeps } from "./types";

/** How far back recorded history is searched for the milestone's earlier size. */
const SCOPE_WINDOW_DAYS = 30;

/**
 * One milestone's items: open work grouped by what it waits on (blocked, unclaimed, in review,
 * idle, in progress), the blocked chains folded by root cause, the newest closed items, and how
 * its size changed over recorded history. Lists are capped at {@link GROUP_CAP} each; counts are
 * exact and `truncated` says when a list or the snapshot is cut.
 */
export async function milestoneItemsBrief(
  deps: BriefDeps,
  projectId: string,
  milestoneNumber: number
): Promise<MilestoneItemsBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const milestone = requireMilestone(snapshot, milestoneNumber);
  const items = snapshot.items.filter((i) => i.milestoneNumber === milestone.number);
  const caveats = snapshotCaveats(snapshot);

  const { groups, blockedByCause, omitted } = groupSprintItems(snapshot, items, now);
  const closedAll = items
    .filter((i) => i.state === "closed")
    .sort((a, b) => Date.parse(b.closedAt ?? b.updatedAt) - Date.parse(a.closedAt ?? a.updatedAt));
  const closed: SprintBriefItem[] = closedAll.slice(0, GROUP_CAP).map((item) => {
    const owner = ownerOf(item);
    return {
      number: item.number,
      title: item.title,
      ...(owner === undefined ? {} : { owner }),
      ageHours: hoursSince(item.closedAt ?? item.updatedAt, now),
    };
  });
  const closedOmitted = Math.max(0, closedAll.length - GROUP_CAP);

  const open = items.length - closedAll.length;
  let scopeChange: MilestoneItemsBrief["scopeChange"];
  if (deps.history === undefined) {
    caveats.push("History is not recorded on this server, so scope change is unknown.");
  } else {
    const series = orderedSeries(await deps.history.series(projectId, SCOPE_WINDOW_DAYS));
    const earlier = series
      .map((d) => ({ day: d.day, m: d.milestones.find((x) => x.number === milestone.number) }))
      .find((d) => d.m !== undefined);
    if (earlier?.m === undefined) {
      caveats.push(
        "No recorded day includes this milestone, so scope change is unknown until history covers it."
      );
    } else {
      const was = earlier.m.open + earlier.m.closed;
      const total = milestone.openIssues + milestone.closedIssues;
      scopeChange = { sinceDay: earlier.day, was, now: total, added: total - was };
    }
  }
  if (omitted + closedOmitted > 0) {
    caveats.push(
      `${countOf(omitted + closedOmitted, "item")} beyond the first ${GROUP_CAP} of a list ${omitted + closedOmitted === 1 ? "is" : "are"} counted but not listed.`
    );
  }

  return {
    ...envelope(snapshot, now, caveats, []),
    milestone: {
      number: milestone.number,
      title: milestone.title,
      ...(milestone.dueOn === undefined ? {} : { dueOn: milestone.dueOn }),
    },
    counts: { open, closed: closedAll.length, total: items.length },
    groups,
    closed,
    blockedByCause,
    ...(scopeChange === undefined ? {} : { scopeChange }),
    truncated: omitted + closedOmitted > 0 || snapshot.meta.truncation.items,
  };
}
