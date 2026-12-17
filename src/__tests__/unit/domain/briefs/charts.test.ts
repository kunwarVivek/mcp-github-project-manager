import { describe, expect, it } from "vitest";
import { burndownChart, cycleTimeChart, velocityChart } from "../../../../domain/briefs";
import type { SnapshotIteration } from "../../../../domain/insights/snapshot";
import { DAY, item, NOW } from "../../services/insights/snapshotFixture";

const iso = (s: string) => new Date(s).toISOString();

const sprint = (
  id: string,
  startDate: string,
  durationDays = 7
): {
  iteration: SnapshotIteration;
  ref: { iterationId: string; title: string; startDate: string; durationDays: number };
} => ({
  iteration: { id, title: `Sprint ${id}`, startDate, durationDays, done: false },
  ref: { iterationId: id, title: `Sprint ${id}`, startDate, durationDays },
});

describe("velocityChart", () => {
  const s1 = sprint("a", "2026-02-10");
  const s2 = sprint("b", "2026-02-17");
  const s3 = sprint("c", "2026-03-09", 14);
  const future = sprint("d", "2026-04-01");

  it("compares committed with completed per started sprint, oldest first, and averages finished ones", () => {
    const items = [
      item({ number: 1, sprint: s1.ref, points: 5, state: "closed" }),
      item({ number: 2, sprint: s1.ref, points: 3 }),
      item({ number: 3, sprint: s2.ref, points: 8, state: "closed" }),
      item({ number: 4, sprint: s3.ref, points: 4, state: "closed" }),
      item({ number: 5, sprint: future.ref, points: 9 }),
    ];
    const chart = velocityChart(
      items,
      [s3.iteration, future.iteration, s2.iteration, s1.iteration],
      6,
      NOW
    );
    expect(chart.unit).toBe("points");
    expect(chart.sprints.map((s) => [s.id, s.committed, s.completed, s.inProgress])).toEqual([
      ["a", 8, 5, false],
      ["b", 8, 8, false],
      ["c", 4, 4, true],
    ]);
    // the running sprint is not part of the average
    expect(chart.averageCompleted).toBe(6.5);
    expect(chart.sprints[0]?.endDate).toBe("2026-02-16");
  });

  it("counts items when any assigned item has no estimate, and keeps only the last N sprints", () => {
    const items = [
      item({ number: 1, sprint: s1.ref, points: 5, state: "closed" }),
      item({ number: 2, sprint: s2.ref, state: "closed" }),
      item({ number: 3, sprint: s2.ref }),
    ];
    const chart = velocityChart(items, [s1.iteration, s2.iteration], 1, NOW);
    expect(chart.unit).toBe("items");
    expect(chart.sprints).toHaveLength(1);
    expect(chart.sprints[0]).toMatchObject({ id: "b", committed: 2, completed: 1 });
  });

  it("is empty before any sprint has started and has no average until one finished", () => {
    expect(velocityChart([], [future.iteration], 6, NOW)).toEqual({ unit: "items", sprints: [] });
    const running = velocityChart(
      [item({ number: 1, sprint: s3.ref, points: 2 })],
      [s3.iteration],
      6,
      NOW
    );
    expect(running.sprints).toHaveLength(1);
    expect(running.averageCompleted).toBeUndefined();
  });
});

describe("burndownChart", () => {
  // Sprint runs Mar 7 to Mar 13; NOW is the middle of Mar 10.
  const s = sprint("x", "2026-03-07");

  it("burns down per day, with work created mid-sprint counted as scope added that day", () => {
    const items = [
      item({
        number: 1,
        sprint: s.ref,
        points: 5,
        createdAt: iso("2026-03-01"),
        state: "closed",
        closedAt: iso("2026-03-08T10:00:00Z"),
      }),
      item({ number: 2, sprint: s.ref, points: 3, createdAt: iso("2026-03-01") }),
      item({ number: 3, sprint: s.ref, points: 2, createdAt: iso("2026-03-09T09:00:00Z") }),
    ];
    const chart = burndownChart(items, s.iteration, NOW);
    expect(chart.unit).toBe("points");
    expect(chart.startScope).toBe(8);
    expect(chart.days).toHaveLength(7);
    expect(chart.days.slice(0, 4).map((d) => [d.date, d.remaining, d.scope])).toEqual([
      ["2026-03-07", 8, 8],
      ["2026-03-08", 3, 8],
      ["2026-03-09", 5, 10],
      ["2026-03-10", 5, 10],
    ]);
    expect(chart.days[0]?.ideal).toBeCloseTo(6.86, 2);
    expect(chart.days[6]).toEqual({ date: "2026-03-13", ideal: 0 });
    expect(chart.days[4]?.remaining).toBeUndefined();
    expect(chart.scopeChanges).toEqual([{ date: "2026-03-09", added: 2 }]);
  });

  it("marks no scope change when everything predates the sprint, and handles an empty sprint", () => {
    const calm = burndownChart(
      [item({ number: 1, sprint: s.ref, points: 4, createdAt: iso("2026-03-01") })],
      s.iteration,
      NOW
    );
    expect(calm.scopeChanges).toEqual([]);
    const empty = burndownChart([], s.iteration, NOW);
    expect(empty.startScope).toBe(0);
    expect(empty.days.every((d) => d.ideal === 0)).toBe(true);
  });

  it("measures only the first day on day one", () => {
    const dayOne = sprint("y", "2026-03-10");
    const chart = burndownChart(
      [item({ number: 1, sprint: dayOne.ref, createdAt: iso("2026-03-01") })],
      dayOne.iteration,
      NOW
    );
    expect(chart.days.filter((d) => d.remaining !== undefined)).toHaveLength(1);
  });
});

describe("cycleTimeChart", () => {
  const closedAfter = (number: number, hours: number, claimedBy?: string, closedDaysAgo = 1) =>
    item({
      number,
      state: "closed",
      claimedBy,
      claimedAt: new Date(NOW.getTime() - closedDaysAgo * DAY - hours * 3_600_000).toISOString(),
      closedAt: new Date(NOW.getTime() - closedDaysAgo * DAY).toISOString(),
    });

  it("lists every claimed-to-closed duration with p50 and p85", () => {
    const items = [
      closedAfter(1, 2, "a"),
      closedAfter(2, 4, "a"),
      closedAfter(3, 10, "b"),
      closedAfter(4, 100, "b", 90), // outside the window
      item({
        number: 5,
        state: "closed",
        claimedBy: "a",
        closedAt: new Date(NOW.getTime() - DAY).toISOString(),
      }), // no claim time
    ];
    const team = cycleTimeChart(items, { windowDays: 30, now: NOW });
    expect(team.hours).toEqual([2, 4, 10]);
    expect(team).toMatchObject({ count: 3, skipped: 1, p50Hours: 4, p85Hours: 10 });
  });

  it("measures work closed through review from its first start, which the claim time no longer records", () => {
    const closedAt = new Date(NOW.getTime() - DAY).toISOString();
    const startedHoursBefore = (hours: number) =>
      new Date(NOW.getTime() - DAY - hours * 3_600_000).toISOString();
    const chart = cycleTimeChart(
      [
        // Approved: the claim was cleared, only the first start survives.
        item({ number: 1, state: "closed", closedAt, startedAt: startedHoursBefore(6) }),
        // Handed over: claimed-at is the review wait (1 h), started-at the work (8 h).
        item({
          number: 2,
          state: "closed",
          closedAt,
          claimedAt: startedHoursBefore(1),
          startedAt: startedHoursBefore(8),
        }),
        // Closed before the field existed: its claim time still counts.
        item({ number: 3, state: "closed", closedAt, claimedAt: startedHoursBefore(2) }),
        item({ number: 4, state: "closed", closedAt }),
      ],
      { windowDays: 30, now: NOW }
    );
    expect(chart.hours).toEqual([2, 6, 8]);
    expect(chart).toMatchObject({ count: 3, skipped: 1 });
  });

  it("has no percentiles when nothing measurable closed", () => {
    const none = cycleTimeChart([item({ number: 1 })], { windowDays: 30, now: NOW });
    expect(none).toMatchObject({ count: 0, hours: [] });
    expect(none.p50Hours).toBeUndefined();
  });
});
