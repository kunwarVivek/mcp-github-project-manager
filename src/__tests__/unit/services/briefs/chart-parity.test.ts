import { describe, expect, it } from "vitest";
import type { AnalyticsItem } from "../../../../domain/analytics-types";
import { type ProjectSnapshot, ProjectSnapshotSchema } from "../../../../domain/insights/snapshot";
import { computeCycleTime } from "../../../../services/AnalyticsService";
import { BriefService } from "../../../../services/briefs/BriefService";

/**
 * The dashboard chart briefs and the `analytics` velocity / burndown actions read one snapshot
 * through one set of rules (unit, closed, item cap); cycle time still reads project items. The
 * fixtures differ on purpose where the old per-surface rules diverged: a Done status on an open
 * issue, and sprints mixing sized and unsized items.
 */
const NOW = new Date("2026-03-18T12:00:00Z");
const S1 = { id: "it-1", title: "Sprint 1", startDate: "2026-03-02", duration: 14 };
const S2 = { id: "it-2", title: "Sprint 2", startDate: "2026-03-16", duration: 14 };

interface Row {
  n: number;
  /** Absent = unsized. */
  points?: number;
  sprint: typeof S1;
  closedAt?: string;
  /** Project Status field value. */
  status?: string;
  createdAt?: string;
}
const rows: Row[] = [
  // Sprint 1: all sized.
  { n: 1, points: 3, sprint: S1, closedAt: "2026-03-05T00:00:00Z", status: "Done" },
  { n: 2, points: 5, sprint: S1, closedAt: "2026-03-10T00:00:00Z", status: "Done" },
  // Done status, but the issue is still open: not closed on any surface.
  { n: 3, points: 2, sprint: S1, status: "Done" },
  // Sprint 2: mixed sized and unsized, so the unit is items; #6 was added after the start.
  { n: 4, points: 4, sprint: S2, closedAt: "2026-03-17T10:00:00Z", status: "Done" },
  { n: 5, sprint: S2, status: "Todo" },
  { n: 6, points: 1, sprint: S2, status: "Todo", createdAt: "2026-03-17T08:00:00Z" },
];
const CREATED = "2026-03-01T00:00:00Z";

const snapshot: ProjectSnapshot = ProjectSnapshotSchema.parse({
  meta: {
    projectId: "PVT_1",
    title: "P",
    repo: { owner: "o", repo: "r" },
    takenAt: NOW.toISOString(),
    graphqlCost: 1,
    pages: 1,
    truncation: { notes: [] },
    totals: { items: rows.length, pullRequests: 0, milestones: 0 },
  },
  items: rows.map((r) => ({
    itemId: `I${r.n}`,
    number: r.n,
    nodeId: `N${r.n}`,
    title: `t${r.n}`,
    url: `https://github.com/o/r/issues/${r.n}`,
    state: r.closedAt ? "closed" : "open",
    createdAt: r.createdAt ?? CREATED,
    updatedAt: CREATED,
    ...(r.closedAt ? { closedAt: r.closedAt } : {}),
    claimedBy: "a1",
    claimedAt: CREATED,
    ...(r.status ? { status: r.status } : {}),
    ...(r.points === undefined ? {} : { points: r.points }),
    sprint: {
      iterationId: r.sprint.id,
      title: r.sprint.title,
      startDate: r.sprint.startDate,
      durationDays: r.sprint.duration,
    },
  })),
  milestones: [],
  iterations: [S1, S2].map((s) => ({
    id: s.id,
    title: s.title,
    startDate: s.startDate,
    durationDays: s.duration,
    done: false,
  })),
  pullRequests: [],
  agents: [],
  platform: { claimDrift: {} },
});

const analyticsItems: AnalyticsItem[] = rows.map((r) => ({
  id: `item-${r.n}`,
  type: "ISSUE",
  createdAt: r.createdAt ?? CREATED,
  updatedAt: CREATED,
  closedAt: r.closedAt ?? null,
  state: r.closedAt ? "CLOSED" : "OPEN",
  status: r.closedAt ? "Done" : "Todo",
  points: r.points ?? null,
  iteration: r.sprint,
  milestone: null,
  fields: {},
}));

const briefs = new BriefService({ snapshots: { take: async () => snapshot }, now: () => NOW });

describe("chart series have one source", () => {
  it("velocity: one unit rule, one closed rule; the report is the chart", async () => {
    const chart = await briefs.velocityChart("PVT_1");
    const report = await briefs.sprintVelocityReport("PVT_1");
    // Sprint 2 mixes sized and unsized items: items for the chart and the report alike.
    expect(chart.unit).toBe("items");
    expect(report.unit).toBe(chart.unit);
    expect(
      report.iterations.map((i) => [i.iterationId, i.committedItems, i.completedItems])
    ).toEqual(chart.sprints.map((s) => [s.id, s.committed, s.completed]));
    expect(report.averageCompleted).toBe(chart.averageCompleted ?? null);
    // #3 reads Done but its issue is open: committed, not completed.
    const s1 = report.iterations.find((i) => i.iterationId === "it-1");
    expect(s1).toMatchObject({
      committedItems: 3,
      completedItems: 2,
      committedPoints: 10,
      completedPoints: 8,
    });
    const s2 = report.iterations.find((i) => i.iterationId === "it-2");
    expect(s2).toMatchObject({ committedItems: 3, completedItems: 1, completedPoints: 4 });
  });

  it("burndown: scope, remaining work and the ideal line agree day by day", async () => {
    const { burndown } = await briefs.burndownChart("PVT_1");
    const report = await briefs.sprintBurndownReport("PVT_1");
    expect(burndown).toBeDefined();
    expect(report.unit).toBe(burndown?.unit);
    expect(report.days).toEqual(
      burndown?.days.map((d) => ({ date: d.date, remaining: d.remaining ?? null, ideal: d.ideal }))
    );
  });

  it("burndown: totalScope is today's scope and scopeAdded says what entered after the start", async () => {
    const report = await briefs.sprintBurndownReport("PVT_1");
    // Started with #4 and #5; #6 was created on 17 March.
    expect(report.unit).toBe("items");
    expect(report.totalScope).toBe(3);
    expect(report.scopeAdded).toBe(1);
    // The ideal line burns the starting scope of 2.
    expect(report.days[0].ideal).toBe(1.86);
    // Remaining is read against the 3 in scope today, not the 2 it started with.
    expect(report.verdict).toMatch(/2 of 3 items remain/);
    expect(report.verdict).toMatch(/1 items? of the scope was added/);
  });

  it("velocity: keeps only the last N sprints and refuses a non-positive N", async () => {
    const last = await briefs.sprintVelocityReport("PVT_1", { lastN: 1 });
    expect(last.iterations.map((i) => i.iterationId)).toEqual(["it-2"]);
    expect(last.averageCompleted).toBeNull();
    await expect(briefs.sprintVelocityReport("PVT_1", { lastN: 0 })).rejects.toThrow("lastN");
  });

  it("burndown: an unknown sprint is refused, and no running sprint is an empty report", async () => {
    await expect(briefs.sprintBurndownReport("PVT_1", "nope")).rejects.toThrow(/not found/);
    const idle = new BriefService({
      snapshots: { take: async () => ({ ...snapshot, iterations: [] }) },
      now: () => NOW,
    });
    expect(await idle.sprintBurndownReport("PVT_1")).toMatchObject({
      iteration: null,
      days: [],
      totalScope: 0,
      scopeAdded: 0,
    });
  });

  it("cycle time: the measured durations agree (analytics reads created-to-done in days)", async () => {
    const chart = await briefs.cycleTimeChart("PVT_1", { days: 30 });
    const report = computeCycleTime(analyticsItems, 30, NOW);
    expect(chart.hours).toHaveLength(report.count);
    expect(report.maxDays).toBeCloseTo(Math.max(...chart.hours) / 24, 1);
    expect(report.minDays).toBeCloseTo(Math.min(...chart.hours) / 24, 1);
  });
});
