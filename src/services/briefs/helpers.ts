import type { StatusUpdateDraftBrief } from "../../domain/briefs";
import type { ProjectSnapshot, SnapshotItem } from "../../domain/insights/snapshot";

export const MS_PER_MINUTE = 60_000;
export const MS_PER_DAY = 86_400_000;

export function issueRef(number: number): string {
  return `#${number}`;
}

export function minutesBetween(from: string, to: Date): number {
  return Math.max(0, Math.round((to.getTime() - Date.parse(from)) / MS_PER_MINUTE));
}

/** Lower is more urgent. Unknown priority labels sort after the known ones. */
export function priorityRank(priority: string | undefined): number {
  const p = (priority ?? "").trim().toLowerCase();
  if (p === "critical" || p === "p0" || p === "urgent") return 0;
  if (p === "high" || p === "p1") return 1;
  if (p === "medium" || p === "p2") return 2;
  if (p === "low" || p === "p3") return 3;
  return 4;
}

/** Submitted for review: the snapshot marks it `awaiting_review`, or the board status says review. */
export function isInReview(item: SnapshotItem): boolean {
  return item.reviewState === "awaiting_review" || /review/i.test(item.status ?? "");
}

export function hasOpenBlocker(item: SnapshotItem): boolean {
  return item.blockedBy.some((b) => b.state === "open");
}

const STARTED_OR_DONE = /done|complete|progress|review|blocked|doing/i;

export type NotReadyReason = "blocked" | "claimed" | "inReview" | "started";

/** Why an open item cannot be picked up now; `undefined` means it is ready work. */
export function notReadyReason(item: SnapshotItem): NotReadyReason | undefined {
  if (item.state !== "open") return "started";
  if (item.claimedBy !== undefined) return "claimed";
  if (isInReview(item)) return "inReview";
  if (hasOpenBlocker(item)) return "blocked";
  if (item.status !== undefined && STARTED_OR_DONE.test(item.status)) return "started";
  return undefined;
}

/** Ready work, most urgent first (priority, then oldest). */
export function readyWork(items: readonly SnapshotItem[]): SnapshotItem[] {
  return items
    .filter((i) => notReadyReason(i) === undefined)
    .sort(
      (a, b) =>
        priorityRank(a.priority) - priorityRank(b.priority) ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.number - b.number
    );
}

/** Points when the item has them, else the estimate; `undefined` when unsized. */
export function sizeOf(item: SnapshotItem, unit: "items" | "points"): number | undefined {
  if (unit === "items") return 1;
  return item.points ?? item.estimate;
}

/** `YYYY-MM-DD` start date as a UTC instant. */
export function dayStart(date: string): number {
  const t = Date.parse(date.length === 10 ? `${date}T00:00:00Z` : date);
  return t;
}

export function snapshotCaveats(snapshot: ProjectSnapshot): string[] {
  const t = snapshot.meta.truncation;
  const caveats = [...t.notes];
  const flagged: string[] = [];
  if (t.items) flagged.push("items");
  if (t.pullRequests) flagged.push("pull requests");
  if (t.milestones) flagged.push("milestones");
  if (flagged.length > 0 && t.notes.length === 0) {
    caveats.push(`Snapshot is incomplete: ${flagged.join(", ")} were capped.`);
  }
  if (snapshot.platform.registryError !== undefined) {
    caveats.push(`Agent registry unreadable: ${snapshot.platform.registryError}`);
  }
  return caveats;
}

export function isComplete(snapshot: ProjectSnapshot): boolean {
  const t = snapshot.meta.truncation;
  return !(t.items || t.pullRequests || t.milestones);
}

/**
 * The status draft as the MCP tool returns it: the body travels once, in the ready-to-send create
 * call. `delta` stays: it is the structured form of the changes the body already narrates.
 */
export function compactStatusDraft(brief: StatusUpdateDraftBrief) {
  const { components: _components, draft, ...rest } = brief;
  const { body: _body, ...summary } = draft;
  return { ...rest, draft: summary };
}
