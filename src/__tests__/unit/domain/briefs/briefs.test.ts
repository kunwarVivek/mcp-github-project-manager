import { describe, expect, it } from "vitest";
import {
  assessMilestoneHealth,
  assessSprintHealth,
  buildReleaseReadiness,
  composeStatusBody,
  MilestoneHealthSchema,
  previewSprintPlan,
  projectExhaustionAt,
  ReleaseReadinessSchema,
  SprintHealthSchema,
  suggestProjectStatus,
  summarizeFleetBudget,
  worstVerdict,
} from "../../../../domain/briefs";

const NOW = new Date("2026-12-07T00:00:00Z");
const inDays = (d: number) => new Date(NOW.getTime() + d * 86_400_000).toISOString();

describe("milestone health", () => {
  const m = (dueDays: number) => ({ title: "v2", dueOn: inDays(dueDays) });

  it("on track when the throughput projection beats the due date", () => {
    const h = assessMilestoneHealth({
      milestone: m(10),
      open: 10,
      closed: 10,
      throughputPerDay: 2,
      now: NOW,
    });
    expect(h.verdict).toBe("on_track");
    expect(h.slipDays).toBeLessThanOrEqual(0);
    expect(h.daysRemaining).toBe(10);
    expect(MilestoneHealthSchema.safeParse(h).success).toBe(true);
  });

  it("small slip is at_risk, large slip off_track, with slipDays reported", () => {
    const small = assessMilestoneHealth({
      milestone: m(10),
      open: 22,
      closed: 0,
      throughputPerDay: 2,
      now: NOW,
    });
    expect(small.verdict).toBe("at_risk");
    expect(small.slipDays).toBe(1);
    const big = assessMilestoneHealth({
      milestone: m(10),
      open: 100,
      closed: 0,
      throughputPerDay: 2,
      now: NOW,
    });
    expect(big.verdict).toBe("off_track");
    expect(big.slipDays).toBe(40);
  });

  it("overdue with open work reports days overdue, not remaining", () => {
    const h = assessMilestoneHealth({
      milestone: m(-4),
      open: 3,
      closed: 7,
      throughputPerDay: 5,
      now: NOW,
    });
    expect(h.verdict).toBe("off_track");
    expect(h.daysOverdue).toBe(4);
    expect(h.daysRemaining).toBeUndefined();
  });

  it("done, unknown and zero-throughput cases are distinguished", () => {
    expect(assessMilestoneHealth({ milestone: m(5), open: 0, closed: 4, now: NOW }).verdict).toBe(
      "done"
    );
    expect(assessMilestoneHealth({ milestone: m(5), open: 4, closed: 0, now: NOW }).verdict).toBe(
      "unknown"
    );
    expect(
      assessMilestoneHealth({
        milestone: { title: "x" },
        open: 4,
        closed: 0,
        throughputPerDay: 1,
        now: NOW,
      }).verdict
    ).toBe("unknown");
    expect(
      assessMilestoneHealth({ milestone: m(5), open: 4, closed: 0, throughputPerDay: 0, now: NOW })
        .verdict
    ).toBe("off_track");
  });
});

describe("sprint health", () => {
  const sprint = { id: "s1", title: "S1", startsAt: inDays(-5), endsAt: inDays(5) };

  it("compares remaining to the ideal burndown", () => {
    const ok = assessSprintHealth({ sprint, unit: "points", scope: 20, completed: 10, now: NOW });
    expect(ok.verdict).toBe("on_track");
    expect(ok.burndown.idealRemaining).toBe(10);
    const behind = assessSprintHealth({
      sprint,
      unit: "points",
      scope: 20,
      completed: 2,
      now: NOW,
    });
    expect(behind.verdict).toBe("off_track");
    expect(behind.burndown.delta).toBe(8);
    expect(behind.projectedSpill).toBeGreaterThan(0);
    expect(SprintHealthSchema.safeParse(behind).success).toBe(true);
  });

  it("finished sprint is done; ended with work left is off_track; no scope is unknown", () => {
    expect(
      assessSprintHealth({ sprint, unit: "items", scope: 4, completed: 4, now: NOW }).verdict
    ).toBe("done");
    const ended = { ...sprint, endsAt: inDays(-1) };
    expect(
      assessSprintHealth({ sprint: ended, unit: "items", scope: 4, completed: 1, now: NOW }).verdict
    ).toBe("off_track");
    expect(
      assessSprintHealth({ sprint, unit: "items", scope: 0, completed: 0, now: NOW }).verdict
    ).toBe("unknown");
  });
});

describe("status draft", () => {
  it("worst verdict wins and maps to the GitHub status", () => {
    expect(suggestProjectStatus(["on_track", "at_risk", "done"])).toBe("AT_RISK");
    expect(suggestProjectStatus(["on_track", "off_track"])).toBe("OFF_TRACK");
    expect(suggestProjectStatus(["done", "done"])).toBe("COMPLETE");
    expect(suggestProjectStatus(["unknown"])).toBe("INACTIVE");
    expect(suggestProjectStatus([])).toBe("INACTIVE");
    expect(worstVerdict(["done", "on_track"])).toBe("on_track");
  });

  it("omits empty sections from the markdown body", () => {
    const body = composeStatusBody({
      shipped: ["#1 login"],
      inFlight: [],
      risks: ["#9 blocked"],
      asks: [],
    });
    expect(body).toContain("## Shipped");
    expect(body).toContain("## Risks");
    expect(body).not.toContain("## In flight");
    expect(body).not.toContain("## Asks");
  });
});

describe("projectExhaustionAt", () => {
  const now = new Date("2026-12-07T12:00:00Z");
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();

  it("a fast burner and a slow burner at the same percentage get different ETAs", () => {
    const fast = projectExhaustionAt({
      usedTokens: 500,
      totalTokens: 1000,
      since: hoursAgo(1),
      now,
    });
    const slow = projectExhaustionAt({
      usedTokens: 500,
      totalTokens: 1000,
      since: hoursAgo(100),
      now,
    });
    expect(fast).toBe(new Date(now.getTime() + 3_600_000).toISOString());
    expect(slow).toBe(new Date(now.getTime() + 100 * 3_600_000).toISOString());
  });

  it("is omitted when it cannot be computed", () => {
    const base = { usedTokens: 10, totalTokens: 100, since: hoursAgo(5), now };
    expect(projectExhaustionAt({ ...base, usedTokens: 0 })).toBeUndefined();
    expect(projectExhaustionAt({ ...base, since: undefined })).toBeUndefined();
    expect(projectExhaustionAt({ ...base, usedTokens: 100 })).toBeUndefined();
    expect(projectExhaustionAt({ ...base, since: now.toISOString() })).toBeUndefined();
  });
});

describe("release readiness", () => {
  it("ready exactly when nothing blocks", () => {
    expect(buildReleaseReadiness([], NOW, "v2").ready).toBe(true);
    const blocked = buildReleaseReadiness(
      [{ kind: "open_issue", ref: "#4", reason: "still open" }],
      NOW
    );
    expect(blocked.ready).toBe(false);
    expect(ReleaseReadinessSchema.safeParse(blocked).success).toBe(true);
    expect(ReleaseReadinessSchema.safeParse({ ...blocked, ready: true }).success).toBe(false);
  });

  it("an incomplete read with nothing blocking is unknown, never ready", () => {
    const unknown = buildReleaseReadiness([], NOW, "v2", false);
    expect(unknown).toMatchObject({ ready: false, verdict: "unknown" });
    expect(ReleaseReadinessSchema.safeParse(unknown).success).toBe(true);
    expect(ReleaseReadinessSchema.safeParse({ ...unknown, ready: true }).success).toBe(false);
  });
});

describe("sprint plan preview", () => {
  const item = (ref: string, size: number) => ({ ref, size });

  it("commits carry-over first, fills by priority and defers what does not fit", () => {
    const p = previewSprintPlan({
      unit: "points",
      velocityHistory: [18, 20, 22],
      carryOver: [item("#1", 5)],
      candidates: [item("#2", 8), item("#3", 8), item("#4", 3)],
    });
    expect(p.velocity.average).toBe(20);
    expect(p.capacity).toBe(20);
    expect(p.proposed).toEqual(["#2", "#4"]);
    expect(p.deferred).toEqual(["#3"]);
    expect(p.committed).toBe(16);
    expect(p.overcommit).toEqual({ isOvercommitted: true, by: 4 });
  });

  it("is not overcommitted when everything fits, and uses explicit capacity over velocity", () => {
    const p = previewSprintPlan({
      unit: "items",
      velocityHistory: [3],
      capacity: 10,
      carryOver: [],
      candidates: [item("#1", 4), item("#2", 4)],
    });
    expect(p.overcommit.isOvercommitted).toBe(false);
    expect(p.deferred).toEqual([]);
  });

  it("has zero velocity, not NaN, without history", () => {
    expect(
      previewSprintPlan({ unit: "items", velocityHistory: [], carryOver: [], candidates: [] })
        .velocity.average
    ).toBe(0);
  });
});

describe("fleet budget", () => {
  it("orders most-urgent first and totals across owners", () => {
    const f = summarizeFleetBudget(
      [
        { agentId: "a", totalTokens: 100, usedTokens: 10, warningFraction: 0.8 },
        { agentId: "b", totalTokens: 100, usedTokens: 85, warningFraction: 0.8 },
        { agentId: "c", totalTokens: 100, usedTokens: 100, warningFraction: 0.8 },
      ],
      NOW
    );
    expect(f.owners.map((o) => o.agentId)).toEqual(["c", "b", "a"]);
    expect(f.owners.map((o) => o.state)).toEqual(["exhausted", "warning", "ok"]);
    expect(f.warning).toBe(1);
    expect(f.exhausted).toBe(1);
    expect(f.usedTokens).toBe(195);
  });
});
