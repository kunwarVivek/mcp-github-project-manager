import { describe, expect, it } from "vitest";
import type { AnalyticsItem } from "../../../../domain/analytics-types";
import { type ProjectSnapshot, ProjectSnapshotSchema } from "../../../../domain/insights/snapshot";
import {
  computeBurndown,
  computeCycleTime,
  computeVelocity,
} from "../../../../services/AnalyticsService";
import { BriefService } from "../../../../services/briefs/BriefService";

/**
 * The dashboard chart briefs and the `analytics` velocity / burndown / cycle-time actions draw
 * from the same domain functions: one fixture read both ways must give the same numbers.
 */
const NOW = new Date("2026-03-18T12:00:00Z");
const S1 = { id: "it-1", title: "Sprint 1", startDate: "2026-03-02", duration: 14 };
const S2 = { id: "it-2", title: "Sprint 2", startDate: "2026-03-16", duration: 14 };

interface Row {
  n: number;
  points: number;
  sprint: typeof S1;
  closedAt?: string;
}
const rows: Row[] = [
  { n: 1, points: 3, sprint: S1, closedAt: "2026-03-05T00:00:00Z" },
  { n: 2, points: 5, sprint: S1, closedAt: "2026-03-10T00:00:00Z" },
  { n: 3, points: 2, sprint: S1 },
  { n: 4, points: 4, sprint: S2, closedAt: "2026-03-17T10:00:00Z" },
  { n: 5, points: 1, sprint: S2 },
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
    createdAt: CREATED,
    updatedAt: CREATED,
    ...(r.closedAt ? { closedAt: r.closedAt } : {}),
    claimedBy: "a1",
    claimedAt: CREATED,
    points: r.points,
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
  createdAt: CREATED,
  updatedAt: CREATED,
  closedAt: r.closedAt ?? null,
  state: r.closedAt ? "CLOSED" : "OPEN",
  status: r.closedAt ? "Done" : "Todo",
  points: r.points,
  iteration: r.sprint,
  milestone: null,
  fields: {},
}));

const briefs = new BriefService({ snapshots: { take: async () => snapshot }, now: () => NOW });

describe("chart series have one source", () => {
  it("velocity: committed, completed and the average agree", async () => {
    const chart = await briefs.velocityChart("PVT_1");
    const report = computeVelocity(analyticsItems, 6, NOW);
    expect(chart.unit).toBe(report.unit);
    expect(
      report.iterations.map((i) => [i.iterationId, i.committedPoints, i.completedPoints])
    ).toEqual(chart.sprints.map((s) => [s.id, s.committed, s.completed]));
    expect(report.averageCompleted).toBe(chart.averageCompleted);
  });

  it("burndown: scope, remaining work and the ideal line agree day by day", async () => {
    const { burndown } = await briefs.burndownChart("PVT_1");
    const report = computeBurndown(analyticsItems, S2, NOW);
    expect(burndown).toBeDefined();
    expect(report.totalScope).toBe(burndown?.startScope);
    expect(report.days).toEqual(
      burndown?.days.map((d) => ({ date: d.date, remaining: d.remaining ?? null, ideal: d.ideal }))
    );
  });

  it("cycle time: the measured durations agree (analytics reads created-to-done in days)", async () => {
    const chart = await briefs.cycleTimeChart("PVT_1", { days: 30 });
    const report = computeCycleTime(analyticsItems, 30, NOW);
    expect(chart.hours).toHaveLength(report.count);
    expect(report.maxDays).toBeCloseTo(Math.max(...chart.hours) / 24, 1);
    expect(report.minDays).toBeCloseTo(Math.min(...chart.hours) / 24, 1);
  });
});
