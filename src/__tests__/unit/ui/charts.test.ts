import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  burndownGeometry,
  burndownNote,
  burndownSummary,
  burndownTable,
  distributionBins,
  distributionGeometry,
  distributionNote,
  distributionSummary,
  niceCeil,
  velocityGeometry,
  velocityNote,
  velocitySummary,
} from "../../../../ui/src/lib/charts";
import { BarSeriesChart, BurndownChart, DistributionChart } from "../../../../ui/src/molecules";
import type {
  BurndownChart as BurndownData,
  CycleTimeChart,
  VelocityChart,
} from "../../../domain/briefs/charts";

const FRAME = { width: 120, height: 120, left: 20, right: 0, top: 0, bottom: 20 };

const velocity = (over: Partial<VelocityChart> = {}): VelocityChart => ({
  unit: "points",
  sprints: [
    {
      id: "a",
      title: "S1",
      startDate: "2026-02-01",
      endDate: "2026-02-07",
      inProgress: false,
      committed: 10,
      completed: 8,
    },
    {
      id: "b",
      title: "S2",
      startDate: "2026-02-08",
      endDate: "2026-02-14",
      inProgress: true,
      committed: 20,
      completed: 5,
    },
  ],
  averageCompleted: 8,
  ...over,
});

describe("niceCeil", () => {
  it("rounds an axis top up to 1, 2 or 5 times a power of ten", () => {
    expect([0, 0.4, 1, 3, 7, 11, 160].map(niceCeil)).toEqual([1, 1, 1, 5, 10, 20, 200]);
  });
});

describe("velocityGeometry", () => {
  it("scales both bars to the same axis, committed behind completed, from a shared baseline", () => {
    const g = velocityGeometry(velocity(), FRAME);
    expect(g.max).toBe(20);
    const [first, second] = g.bars;
    expect(first?.committed.height).toBe(50); // 10 of 20 over 100px
    expect(first?.completed.height).toBe(40);
    expect(second?.committed.y).toBe(0);
    expect(first?.committed.width).toBeGreaterThan(first?.completed.width ?? 0);
    expect(first && first.committed.y + first.committed.height).toBe(g.baseline);
    expect(g.averageY).toBe(60); // 8 of 20
  });

  it("draws nothing for no sprint and no average line before one finished", () => {
    expect(velocityGeometry(velocity({ sprints: [] }), FRAME).bars).toEqual([]);
    expect(
      velocityGeometry(velocity({ averageCompleted: undefined }), FRAME).averageY
    ).toBeUndefined();
  });

  it("says why it cannot compare yet", () => {
    expect(velocityNote(velocity({ sprints: [] }))).toContain("No sprint has started");
    expect(velocityNote(velocity({ averageCompleted: undefined }))).toContain("no comparison yet");
    expect(velocityNote(velocity({ sprints: velocity().sprints.slice(0, 1) }))).toContain(
      "One sprint so far"
    );
    expect(velocityNote(velocity())).toBeUndefined();
    expect(velocitySummary(velocity())).toContain("S2 so far completed 5 points of 20 points");
  });
});

const burndown = (over: Partial<BurndownData> = {}): BurndownData => ({
  unit: "points",
  sprint: { id: "x", title: "Sprint X", startDate: "2026-03-07", endDate: "2026-03-10" },
  startScope: 8,
  days: [
    { date: "2026-03-07", remaining: 8, scope: 8, ideal: 6 },
    { date: "2026-03-08", remaining: 3, scope: 8, ideal: 4 },
    { date: "2026-03-09", remaining: 6, scope: 11, ideal: 2 },
    { date: "2026-03-10", ideal: 0 },
  ],
  scopeChanges: [{ date: "2026-03-09", added: 3 }],
  ...over,
});

describe("burndownGeometry", () => {
  it("starts both lines at the starting scope and stops the remaining line at the last measured day", () => {
    const g = burndownGeometry(burndown(), FRAME);
    expect(g.max).toBe(20); // the scope peaked at 11
    expect(g.measuredDays).toBe(3);
    expect(g.idealPath.startsWith("M20 60 ")).toBe(true); // 8 of 20 over 100px
    expect(g.idealPath.split("L")).toHaveLength(5); // start + 4 days
    expect(g.remainingPath.split("L")).toHaveLength(4); // start + 3 measured days
    expect(g.latest).toEqual({ x: 95, y: 70 }); // index 3 of 4 over 100px from left 20; 6 of 20
  });

  it("puts the scope mark on the remaining line at the day the scope arrived", () => {
    const g = burndownGeometry(burndown(), FRAME);
    expect(g.scopeMarks).toEqual([{ x: 95, y: 70, added: 3, date: "2026-03-09" }]);
    expect(burndownGeometry(burndown({ scopeChanges: [] }), FRAME).scopeMarks).toEqual([]);
  });

  it("draws only the ideal line before any day is measured", () => {
    const days = burndown().days.map((d) => ({ date: d.date, ideal: d.ideal }));
    const g = burndownGeometry(burndown({ days }), FRAME);
    expect(g.remainingPath).toBe("");
    expect(g.latest).toBeUndefined();
    expect(g.idealPath).not.toBe("");
    expect(burndownGeometry(burndown({ days: [] }), FRAME).idealPath).toBe("");
  });

  it("describes where the sprint stands against the ideal, and what scope was added", () => {
    const text = burndownSummary(burndown());
    expect(text).toContain("On 2026-03-09, 6 points remain, 4 points behind the ideal line");
    expect(text).toContain("3 points of scope was added");
    const table = burndownTable(burndown());
    expect(table.rows[2]).toEqual(["2026-03-09", "6", "2", "11", "+3"]);
    expect(table.rows[3]?.[1]).toBe("not yet");
  });

  it("calls day one day one, not a flat line", () => {
    const dayOne = burndown({
      days: [
        { date: "2026-03-07", remaining: 8, scope: 8, ideal: 6 },
        ...burndown()
          .days.slice(1)
          .map((d) => ({ date: d.date, ideal: d.ideal })),
      ],
      scopeChanges: [],
    });
    expect(burndownNote(dayOne)).toContain("no comparison yet");
    expect(burndownNote(burndown())).toBeUndefined();
    expect(burndownNote(burndown({ startScope: 0, days: [] }))).toContain("holds no work");
  });
});

describe("distribution", () => {
  it("bins every value once, the largest in the last bin, with tidy widths", () => {
    const { step, bins } = distributionBins([1, 2, 2, 9, 40], 8);
    expect(step).toBe(5);
    expect(bins).toHaveLength(9);
    expect(bins.reduce((n, b) => n + b.count, 0)).toBe(5);
    expect(bins[0]?.count).toBe(3); // 1, 2, 2 fall in [0,5)
  });

  it("returns no bins for no values", () => {
    expect(distributionBins([])).toEqual({ step: 1, bins: [] });
  });

  it("places the p50 and p85 markers on the same axis as the bars", () => {
    const chart: CycleTimeChart = {
      basis: "claimed",
      windowDays: 30,
      count: 4,
      skipped: 0,
      p50Hours: 5,
      p85Hours: 10,
      hours: [2, 4, 6, 10],
    };
    const g = distributionGeometry(chart, FRAME, 2);
    const last = g.bars[g.bars.length - 1];
    expect(last && last.rect.x + last.rect.width).toBeLessThan(120);
    const [p50, p85] = g.markers;
    expect(p50?.key).toBe("p50");
    expect(p85 && p50 && p85.x > p50.x).toBe(true);
  });

  it("is honest about an empty or tiny sample", () => {
    const base: CycleTimeChart = {
      basis: "claimed",
      windowDays: 30,
      count: 0,
      skipped: 0,
      hours: [],
    };
    expect(distributionNote(base)).toContain("no comparison yet");
    expect(distributionGeometry(base, FRAME).bars).toEqual([]);
    expect(distributionSummary(base)).toContain("nothing closed");
    expect(distributionNote({ ...base, count: 3, p50Hours: 2, hours: [1, 2, 3] })).toContain(
      "rough"
    );
    expect(distributionNote({ ...base, count: 9, p50Hours: 2, hours: [1] })).toBeUndefined();
    expect(
      distributionSummary({ ...base, count: 9, p50Hours: 3, p85Hours: 9, agentId: "w1", hours: [] })
    ).toContain("Cycle time of w1 over 9 closed items");
  });
});

describe("chart molecules", () => {
  it("name the chart and carry its numbers as text and a table", () => {
    const html = renderToStaticMarkup(
      createElement(BarSeriesChart, { chart: velocity(), label: "Velocity" })
    );
    expect(html).toContain('role="img"');
    expect(html).toContain("Velocity. Velocity over 2 sprints");
    expect(html).toContain("<table");
    expect(html).toContain("Running");
  });

  it("show only words and the empty note when there is nothing to draw", () => {
    const html = renderToStaticMarkup(
      createElement(BarSeriesChart, { chart: velocity({ sprints: [] }), label: "Velocity" })
    );
    expect(html).not.toContain("<svg");
    expect(html).toContain("No sprint has started");
    const cycle = renderToStaticMarkup(
      createElement(DistributionChart, {
        chart: { basis: "claimed", windowDays: 30, count: 0, skipped: 0, hours: [] },
        label: "Cycle time",
      })
    );
    expect(cycle).not.toContain("<svg");
    expect(cycle).toContain("no comparison yet");
  });

  it("scales to its container and marks scope added on the burndown", () => {
    const html = renderToStaticMarkup(
      createElement(BurndownChart, { chart: burndown(), label: "Burndown" })
    );
    expect(html).toContain("viewBox=");
    expect(html).not.toMatch(/<svg[^>]* width=/);
    expect(html).toContain("+3");
    expect(html).toContain("Scope added");
  });
});
