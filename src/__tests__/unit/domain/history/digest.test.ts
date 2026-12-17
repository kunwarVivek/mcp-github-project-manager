import { describe, expect, it } from "vitest";
import { agentKey } from "../../../../domain/agent-orchestration-types";
import {
  burnRate,
  costPerOutcome,
  type DailyDigest,
  DailyDigestSchema,
  deltaVsPrevious,
  forecastDrift,
  milestoneCommitment,
} from "../../../../domain/history";

function digest(day: string, over: Partial<DailyDigest> = {}): DailyDigest {
  return {
    projectId: "PVT_1",
    day,
    generatedAt: `${day}T12:00:00.000Z`,
    truncated: false,
    counts: { open: 10, closed: 0, inProgress: 0, inReview: 0, blocked: 0, ready: 0 },
    closedToday: 0,
    mergedPrsToday: 0,
    milestones: [],
    budgets: [],
    insights: [],
    ...over,
  };
}

const budget = (usedTokens: number, ownerId = "o1") => [{ ownerId, usedTokens, totalTokens: 1000 }];

describe("DailyDigest", () => {
  it("round-trips through JSON with optional parts", () => {
    const full = digest("2026-12-10", {
      milestones: [
        {
          number: 3,
          title: "v2",
          dueOn: "2026-12-31T00:00:00.000Z",
          open: 2,
          closed: 5,
          forecastAt: "2026-12-29T00:00:00.000Z",
          verdict: "on_track",
        },
      ],
      sprint: { id: "s1", title: "S1", scope: 8, completed: 3, remaining: 5, elapsedFraction: 0.4 },
      budgets: budget(100),
      insights: [{ id: "i1", type: "blocked_chain", severity: "high", score: 80 }],
      cycleP50Hours: 12.5,
    });
    expect(DailyDigestSchema.parse(JSON.parse(JSON.stringify(full)))).toEqual(full);
  });

  it("rejects a day that is not a calendar date", () => {
    expect(() => DailyDigestSchema.parse(digest("2026-02-30"))).toThrow();
    expect(() => DailyDigestSchema.parse(digest("12/10/2026"))).toThrow();
  });
});

describe("deltaVsPrevious", () => {
  it("compares the latest day with the day periodDays earlier", () => {
    const series = [
      digest("2026-12-03", { closedToday: 2 }),
      digest("2026-12-10", { closedToday: 7 }),
    ];
    expect(deltaVsPrevious(series, "closedToday", 7)).toMatchObject({
      previousDay: "2026-12-03",
      delta: 5,
      gapDays: 0,
    });
  });

  it("falls back to the nearest earlier day when the exact one is missing, and reports the gap", () => {
    const series = [
      digest("2026-12-01", { counts: { ...digest("x").counts, open: 20 } }),
      digest("2026-12-09", { counts: { ...digest("x").counts, open: 14 } }),
    ];
    const result = deltaVsPrevious(series, "open", 7);
    expect(result).toMatchObject({ previousDay: "2026-12-01", delta: -6, gapDays: 1 });
  });

  it("is undefined when there is no earlier day, or it is too old to compare", () => {
    expect(deltaVsPrevious([digest("2026-12-10")], "open", 7)).toBeUndefined();
    expect(
      deltaVsPrevious([digest("2026-11-01"), digest("2026-12-10")], "open", 7)
    ).toBeUndefined();
    expect(deltaVsPrevious([], "open", 7)).toBeUndefined();
  });

  it("is undefined for an absent metric instead of treating it as zero", () => {
    const series = [digest("2026-12-03"), digest("2026-12-10", { cycleP50Hours: 8 })];
    expect(deltaVsPrevious(series, "cycleP50Hours", 7)).toBeUndefined();
  });

  it("ignores input order and duplicate days (the later entry wins)", () => {
    const series = [
      digest("2026-12-10", { closedToday: 1 }),
      digest("2026-12-03", { closedToday: 1 }),
      digest("2026-12-10", { closedToday: 4 }),
    ];
    expect(deltaVsPrevious(series, "closedToday", 7)?.delta).toBe(3);
  });
});

describe("burnRate", () => {
  it("is tokens per day across the recorded span, so a missing day widens the span", () => {
    const series = [
      digest("2026-12-01", { budgets: budget(100) }),
      digest("2026-12-02", { budgets: budget(200) }),
      digest("2026-12-05", { budgets: budget(500) }),
    ];
    expect(burnRate(series, "o1", 7)).toMatchObject({ tokensPerDay: 100, fromDay: "2026-12-01" });
  });

  it("does not count a budget reset as negative spend", () => {
    const series = [
      digest("2026-12-01", { budgets: budget(900) }),
      digest("2026-12-02", { budgets: budget(100) }),
      digest("2026-12-03", { budgets: budget(300) }),
    ];
    expect(burnRate(series, "o1", 7)?.tokensPerDay).toBe(100);
  });

  it("uses only the window and only the named owner; needs two points", () => {
    const series = [
      digest("2026-11-01", { budgets: budget(0) }),
      digest("2026-12-09", { budgets: budget(1000) }),
      digest("2026-12-10", { budgets: [...budget(1100), ...budget(5, "o2")] }),
    ];
    expect(burnRate(series, "o1", 7)?.tokensPerDay).toBe(100);
    expect(burnRate(series, "o2", 7)).toBeUndefined();
    expect(burnRate([], "o1", 7)).toBeUndefined();
  });
});

describe("forecastDrift", () => {
  const ms = (forecastAt?: string) => [
    {
      number: 3,
      title: "v2",
      open: 1,
      closed: 1,
      verdict: "at_risk" as const,
      ...(forecastAt ? { forecastAt } : {}),
    },
  ];

  it("is the forecast movement between the first and last forecast, skipping days without one", () => {
    const series = [
      digest("2026-12-01", { milestones: ms("2026-12-20T00:00:00.000Z") }),
      digest("2026-12-05", { milestones: ms() }),
      digest("2026-12-09", { milestones: ms("2026-12-27T00:00:00.000Z") }),
    ];
    expect(forecastDrift(series, 3)).toMatchObject({ driftDays: 7, firstDay: "2026-12-01" });
  });

  it("is negative when the forecast improves and undefined with fewer than two forecasts", () => {
    const early = [
      digest("2026-12-01", { milestones: ms("2026-12-20T00:00:00.000Z") }),
      digest("2026-12-02", { milestones: ms("2026-12-18T00:00:00.000Z") }),
    ];
    expect(forecastDrift(early, 3)?.driftDays).toBe(-2);
    expect(forecastDrift([early[0] as DailyDigest], 3)).toBeUndefined();
    expect(forecastDrift(early, 99)).toBeUndefined();
  });
});

describe("costPerOutcome", () => {
  it("divides spend across owners by closed items and merged PRs, and reports missing days", () => {
    const series = [
      digest("2026-12-04", { budgets: [...budget(0), ...budget(0, "o2")] }),
      digest("2026-12-08", {
        closedToday: 2,
        mergedPrsToday: 1,
        budgets: [...budget(300), ...budget(100, "o2")],
      }),
      digest("2026-12-10", {
        closedToday: 2,
        mergedPrsToday: 1,
        budgets: [...budget(500), ...budget(100, "o2")],
      }),
    ];
    const result = costPerOutcome(series, 7);
    expect(result).toMatchObject({
      tokens: 600,
      closedItems: 4,
      mergedPrs: 2,
      tokensPerClosedItem: 150,
      tokensPerMergedPr: 300,
      missingDays: 4,
    });
  });

  it("omits a ratio whose outcome count is zero and is undefined without two recorded days", () => {
    const series = [
      digest("2026-12-09", { budgets: budget(0) }),
      digest("2026-12-10", { budgets: budget(50) }),
    ];
    const result = costPerOutcome(series, 7);
    expect(result?.tokens).toBe(50);
    expect(result).not.toHaveProperty("tokensPerClosedItem");
    expect(costPerOutcome([digest("2026-12-10")], 7)).toBeUndefined();
  });
});

describe("agentKey", () => {
  it("is stable across case, spacing and punctuation", () => {
    expect(agentKey("Coder One", "Claude Code", "Alice")).toBe("coder-one:claude-code:alice");
    expect(agentKey("  coder  one ", "claude-code", "ALICE")).toBe(
      agentKey("Coder One", "Claude Code", "Alice")
    );
  });

  it("keeps distinct identities distinct and never lets a part contain the separator", () => {
    expect(agentKey("a:b", "c", "d")).not.toBe(agentKey("a", "b:c", "d"));
    expect(agentKey("w", "codex", "alice")).not.toBe(agentKey("w", "codex", "bob"));
  });
});

describe("milestoneCommitment", () => {
  const row = (dueOn: string, open: number, closed: number, forecastAt?: string) => ({
    number: 3,
    title: "v2",
    dueOn,
    open,
    closed,
    ...(forecastAt ? { forecastAt } : {}),
    verdict: "at_risk" as const,
  });

  it("measures a 7-day forecast slip, scope growth and keeps the earliest due date", () => {
    const series = [
      digest("2026-12-03", {
        milestones: [row("2026-12-20T00:00:00.000Z", 6, 4, "2026-12-15T00:00:00.000Z")],
      }),
      digest("2026-12-10", {
        milestones: [row("2026-12-27T00:00:00.000Z", 8, 5, "2026-12-22T00:00:00.000Z")],
      }),
    ];
    expect(milestoneCommitment(series, 3, "2026-12-10", 13)).toEqual({
      baselineDay: "2026-12-03",
      originalDueOn: "2026-12-20T00:00:00.000Z",
      slipDelta7d: 7,
      scopeAddedSinceBaseline: 3,
    });
  });

  it("ignores forecasts older than 7 days and is undefined without the milestone", () => {
    const series = [
      digest("2026-12-01", {
        milestones: [row("2026-12-20T00:00:00.000Z", 6, 4, "2026-12-15T00:00:00.000Z")],
      }),
      digest("2026-12-10", {
        milestones: [row("2026-12-20T00:00:00.000Z", 6, 4, "2026-12-22T00:00:00.000Z")],
      }),
    ];
    expect(milestoneCommitment(series, 3, "2026-12-10", 10)?.slipDelta7d).toBeUndefined();
    expect(milestoneCommitment(series, 9, "2026-12-10", 10)).toBeUndefined();
    expect(milestoneCommitment([], 3, "2026-12-10", 10)).toBeUndefined();
  });
});
