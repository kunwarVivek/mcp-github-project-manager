import { assessSprintLoad, type SprintLoad } from "../../domain/briefs";
import { sizeOf } from "./helpers";
import { planUnit, velocityHistory } from "./sprint-plan";
import type { BriefDeps } from "./types";

/**
 * Load committed to `sprintId` against its capacity, by the rule the plan preview uses.
 * `moved` are issues (by number) or project items (by PVTI id) just moved in: they count
 * even when the snapshot has not seen the move yet. An item without an estimate counts as 1, as in the plan preview.
 */
export async function sprintLoad(
  deps: BriefDeps,
  projectId: string,
  sprintId: string,
  moved: { issueNumbers?: readonly number[]; itemIds?: readonly string[] } = {}
): Promise<SprintLoad> {
  const snapshot = await deps.snapshots.take(projectId);
  const unit = planUnit(snapshot);
  const numbers = new Set(moved.issueNumbers ?? []);
  const movedItems = new Set(moved.itemIds ?? []);
  for (const item of snapshot.items) {
    if (movedItems.has(item.itemId)) numbers.add(item.number);
  }
  for (const item of snapshot.items) {
    if (item.sprint?.iterationId === sprintId) numbers.add(item.number);
  }
  const byNumber = new Map(snapshot.items.map((i) => [i.number, i]));
  let committed = 0;
  for (const n of numbers) {
    const item = byNumber.get(n);
    const size = item === undefined ? undefined : sizeOf(item, unit);
    committed += size !== undefined && size > 0 ? size : 1;
  }
  return assessSprintLoad({ unit, velocityHistory: velocityHistory(snapshot, unit), committed });
}
