import { describe, expect, it, vi } from "vitest";
import type { Agent } from "../../../../domain/agent-orchestration-types";
import { reworkKey } from "../../../../domain/insights/rework";
import type { SnapshotItem } from "../../../../domain/insights/snapshot";
import type { AgentStore } from "../../../../infrastructure/agent/AgentStore";
import type {
  GitHubProjectSnapshotRepository,
  GitHubSnapshotData,
} from "../../../../infrastructure/github/repositories/GitHubProjectSnapshotRepository";
import {
  ProjectSnapshotService,
  type ReworkSource,
} from "../../../../services/insights/ProjectSnapshotService";
import { ReworkScanner } from "../../../../services/insights/ReworkScanner";

const REJECTED = { body: "## Agent Work Rejected\n\n**Feedback:** no" };
const CHATTER = { body: "looks fine" };

/** A fake comment port: `threads[number]` is the issue's whole comment list. */
function github(threads: Record<number | string, Array<{ body: string }>>) {
  const readPage = vi.fn(
    async (issue: { repository?: string; number: number }, after: string | null, first: number) => {
      const all =
        threads[issue.repository ? `${issue.repository}#${issue.number}` : issue.number] ?? [];
      const start = after ? Number(after) : 0;
      const end = Math.min(start + first, all.length);
      return {
        bodies: all.slice(start, end).map((c) => c.body),
        hasNextPage: end < all.length,
        endCursor: String(end),
      };
    }
  );
  return { readPage };
}

const item = (number: number, over: Partial<SnapshotItem> = {}): SnapshotItem =>
  ({
    itemId: `i${number}`,
    number,
    nodeId: `I_${number}`,
    title: "t",
    url: "u",
    state: "open",
    labels: [],
    assignees: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-05T00:00:00.000Z",
    fields: {},
    rejectionCount: 10,
    rejectionsPartial: true,
    blockedBy: [],
    agentStatus: "review",
    reviewState: "awaiting_review",
    status: "In Review",
    ...over,
  }) as SnapshotItem;

describe("ReworkScanner", () => {
  it("pages the whole thread: 15 rejections report 15, not the 10-comment lower bound", async () => {
    const thread = Array.from({ length: 15 }, () => REJECTED).flatMap((r) => [r, CHATTER]);
    const gh = github({ 7: thread });
    const scanner = new ReworkScanner(gh, { pageSize: 10 });

    const result = await scanner.scan([item(7)]);

    expect(result.counts.get(reworkKey({ number: 7 }))).toBe(15);
    expect(result.skipped).toBe(0);
    expect(gh.readPage).toHaveBeenCalledTimes(3);
  });

  it("does not page an unchanged thread again, and does when a comment moved updatedAt", async () => {
    const gh = github({ 7: [REJECTED] });
    const scanner = new ReworkScanner(gh);
    await scanner.scan([item(7)]);
    await scanner.scan([item(7)]);
    expect(gh.readPage).toHaveBeenCalledTimes(1);
    await scanner.scan([item(7, { updatedAt: "2026-12-06T00:00:00.000Z" })]);
    expect(gh.readPage).toHaveBeenCalledTimes(2);
  });

  it("reports items the page budget could not finish instead of counting them partly", async () => {
    const gh = github({
      1: Array.from({ length: 30 }, () => REJECTED),
      2: Array.from({ length: 30 }, () => REJECTED),
    });
    const scanner = new ReworkScanner(gh, { pageSize: 10, maxPages: 4, concurrency: 1 });

    const result = await scanner.scan([item(1), item(2)]);

    expect(result.counts.get(reworkKey({ number: 1 }))).toBe(30);
    expect(result.counts.has(reworkKey({ number: 2 }))).toBe(false);
    expect(result.skipped).toBe(1);
  });

  it("reads each item from its own repository and keeps same-numbered issues apart", async () => {
    const gh = github({
      "o/r#7": [REJECTED],
      "o/other#7": [REJECTED, REJECTED, REJECTED],
    });
    const scanner = new ReworkScanner(gh);
    const a = item(7, { repository: "o/r" });
    const b = item(7, { repository: "o/other" });

    const result = await scanner.scan([a, b]);

    expect(result.counts.get(reworkKey(a))).toBe(1);
    expect(result.counts.get(reworkKey(b))).toBe(3);
    expect(gh.readPage.mock.calls.map(([issue]) => issue.repository).sort()).toEqual([
      "o/other",
      "o/r",
    ]);
    await scanner.scan([a, b]);
    expect(gh.readPage).toHaveBeenCalledTimes(2);
  });
});

describe("ProjectSnapshotService rework scan", () => {
  const data = (items: SnapshotItem[]): GitHubSnapshotData =>
    ({
      projectId: "PVT_1",
      title: "Board",
      repo: { owner: "o", repo: "r" },
      takenAt: "2026-12-07T00:00:00.000Z",
      graphqlCost: 1,
      pages: 1,
      truncation: { items: false, pullRequests: false, milestones: false, notes: [] },
      totals: { items: items.length, pullRequests: 0, milestones: 0 },
      items,
      milestones: [],
      iterations: [],
      pullRequests: [],
    }) as GitHubSnapshotData;

  const make = (items: SnapshotItem[], scan: ReworkSource["scan"]) =>
    new ProjectSnapshotService(
      { read: async () => data(items) } as unknown as GitHubProjectSnapshotRepository,
      { listAgents: async () => [] as Agent[] } as unknown as AgentStore,
      undefined,
      { rework: { scan } }
    );

  it("scans only in-review items whose thread outgrew the snapshot window", async () => {
    const scan = vi.fn(async (items: readonly SnapshotItem[]) => ({
      counts: new Map(items.map((i) => [reworkKey(i), 15])),
      skipped: 0,
    }));
    const inReview = item(1);
    const exactInReview = item(2, { rejectionCount: 3, rejectionsPartial: undefined });
    const working = item(3, {
      agentStatus: "in_progress",
      reviewState: undefined,
      status: "In Progress",
    });
    const closed = item(4, { state: "closed" });

    const snapshot = await make([inReview, exactInReview, working, closed], scan).take("PVT_1");

    expect(scan.mock.calls[0]?.[0].map((i: SnapshotItem) => i.number)).toEqual([1]);
    const byNumber = new Map(snapshot.items.map((i) => [i.number, i]));
    expect(byNumber.get(1)).toMatchObject({ rejectionCount: 15 });
    expect(byNumber.get(1)?.rejectionsPartial).toBeUndefined();
    expect(byNumber.get(2)?.rejectionCount).toBe(3);
    expect(byNumber.get(3)?.rejectionCount).toBe(10);
    expect(byNumber.get(4)?.rejectionCount).toBe(10);
    expect(snapshot.meta.truncation.rework).toBeUndefined();
  });

  it("flags truncation and keeps the lower bound when the budget cut the scan", async () => {
    const scan = vi.fn(async () => ({ counts: new Map<string, number>(), skipped: 1 }));
    const snapshot = await make([item(1)], scan).take("PVT_1");

    expect(snapshot.items[0]).toMatchObject({ rejectionCount: 10, rejectionsPartial: true });
    expect(snapshot.meta.truncation.rework).toBe(true);
    expect(snapshot.meta.truncation.notes.join(" ")).toContain("Rework scan hit its budget");
  });

  it("does not scan when every in-review thread already fits the snapshot window", async () => {
    const scan = vi.fn(async () => ({ counts: new Map<string, number>(), skipped: 0 }));
    await make([item(1, { rejectionsPartial: undefined })], scan).take("PVT_1");
    expect(scan).not.toHaveBeenCalled();
  });
});
