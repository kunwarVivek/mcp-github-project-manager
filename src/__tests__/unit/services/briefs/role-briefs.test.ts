import { describe, expect, it, vi } from "vitest";
import type { DailyDigest } from "../../../../domain/history";
import { type ProjectSnapshot, ProjectSnapshotSchema } from "../../../../domain/insights/snapshot";
import type { Insight } from "../../../../domain/insights/types";
import { BriefService } from "../../../../services/briefs/BriefService";
import type { BriefServiceOptions } from "../../../../services/briefs/types";

const NOW = new Date("2026-12-07T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const fromNow = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

type Item = ProjectSnapshot["items"][number];
type Agent = ProjectSnapshot["agents"][number];

function item(number: number, over: Partial<Item> = {}): Item {
  return {
    itemId: `PVTI_${number}`,
    number,
    nodeId: `I_${number}`,
    title: `Item ${number}`,
    url: `https://github.com/o/r/issues/${number}`,
    state: "open",
    labels: [],
    assignees: [],
    createdAt: ago(30 * DAY),
    updatedAt: ago(DAY),
    rejectionCount: 0,
    blockedBy: [],
    fields: {},
    ...over,
  } as Item;
}

function snap(over: Partial<ProjectSnapshot> & { truncation?: object } = {}): ProjectSnapshot {
  const { truncation, ...rest } = over;
  return ProjectSnapshotSchema.parse({
    meta: {
      projectId: "PVT_1",
      title: "P",
      repo: { owner: "o", repo: "r" },
      takenAt: NOW.toISOString(),
      graphqlCost: 3,
      pages: 1,
      truncation: { notes: [], ...(truncation ?? {}) },
      totals: { items: 0, pullRequests: 0, milestones: 0 },
    },
    items: [],
    milestones: [],
    iterations: [],
    pullRequests: [],
    agents: [],
    platform: { claimDrift: {} },
    ...rest,
  });
}

function service(snapshot: ProjectSnapshot, extra: Partial<BriefServiceOptions> = {}) {
  return new BriefService({ snapshots: { take: async () => snapshot }, now: () => NOW, ...extra });
}

function digest(day: string, over: Partial<DailyDigest> = {}): DailyDigest {
  return {
    projectId: "PVT_1",
    day,
    generatedAt: `${day}T08:00:00.000Z`,
    truncated: false,
    counts: { open: 10, closed: 5, inProgress: 2, inReview: 1, blocked: 0, ready: 3 },
    closedToday: 0,
    mergedPrsToday: 0,
    milestones: [],
    budgets: [],
    insights: [],
    ...over,
  };
}

const withDecision = (question: string): Insight =>
  ({
    id: "milestone_at_risk:milestone:1",
    decision: {
      question,
      options: [{ label: "Re-baseline", consequence: "Date moves to the forecast." }],
    },
  }) as unknown as Insight;

describe("BriefService.execSummary", () => {
  // Milestone 1: 6 open, 14 closed in the window (1/day -> done in 6 days).
  function release(
    dueInDays: number,
    over: Partial<ProjectSnapshot> & { truncation?: object } = {}
  ) {
    const items = [
      ...Array.from({ length: 6 }, (_, i) => item(100 + i, { milestoneNumber: 1 })),
      ...Array.from({ length: 14 }, (_, i) =>
        item(200 + i, {
          milestoneNumber: 1,
          state: "closed",
          closedAt: ago((i + 1) * 0.5 * DAY),
        })
      ),
    ];
    return snap({
      items,
      milestones: [
        {
          number: 1,
          title: "v1",
          state: "open",
          openIssues: 6,
          closedIssues: 14,
          dueOn: fromNow(dueInDays * DAY),
        },
      ],
      ...over,
    });
  }
  const root = (used: number, total = 10_000): Agent =>
    ({
      id: "root",
      name: "root",
      status: "working",
      registeredAt: ago(10 * DAY),
      budget: { used, total },
    }) as Agent;

  it("is off_track for an overdue milestone, and says how overdue", async () => {
    const s = snap({
      milestones: [
        {
          number: 1,
          title: "v1",
          state: "open",
          openIssues: 5,
          closedIssues: 15,
          dueOn: ago(3 * DAY),
        },
      ],
    });
    const brief = await service(s).execSummary("PVT_1");
    expect(brief.verdict).toBe("off_track");
    expect(brief.reasons[0]).toMatch(/3 days past due/);
    expect(brief.milestone).toMatchObject({ number: 1, title: "v1" });
    expect(brief.headline).toContain("off track");
    expect(brief.nextActions.length).toBeGreaterThan(0);
  });

  it("is on_track when the closing rate lands before the due date", async () => {
    const brief = await service(release(10)).execSummary("PVT_1");
    expect(brief.verdict).toBe("on_track");
    expect(brief.milestone?.forecastAt).toBeDefined();
    expect(brief.milestone?.slipDays).toBeLessThanOrEqual(0);
    expect(brief.reasons.length).toBeLessThanOrEqual(3);
  });

  it("judges the nearest-due open milestone, not a closed or later one", async () => {
    const s = snap({
      milestones: [
        {
          number: 1,
          title: "old",
          state: "closed",
          openIssues: 0,
          closedIssues: 4,
          dueOn: ago(30 * DAY),
        },
        {
          number: 2,
          title: "later",
          state: "open",
          openIssues: 3,
          closedIssues: 1,
          dueOn: fromNow(30 * DAY),
        },
        {
          number: 3,
          title: "next",
          state: "open",
          openIssues: 3,
          closedIssues: 1,
          dueOn: fromNow(10 * DAY),
        },
      ],
    });
    const brief = await service(s).execSummary("PVT_1");
    expect(brief.milestone?.title).toBe("next");
  });

  it("judges the release ahead, not an earlier open milestone that is empty or whose every item is closed", async () => {
    const s = snap({
      milestones: [
        {
          number: 3,
          title: "empty",
          state: "open",
          openIssues: 0,
          closedIssues: 0,
          dueOn: fromNow(3 * DAY),
        },
        {
          number: 4,
          title: "finished",
          state: "open",
          openIssues: 0,
          closedIssues: 6,
          dueOn: fromNow(4 * DAY),
        },
        {
          number: 5,
          title: "ahead",
          state: "open",
          openIssues: 5,
          closedIssues: 1,
          dueOn: fromNow(5 * DAY),
        },
      ],
    });
    const brief = await service(s).execSummary("PVT_1");
    expect(brief.milestone?.title).toBe("ahead");
  });

  it("flags a budget that runs out before the milestone is due, from the linear burn", async () => {
    // 5000 of 10000 tokens in 10 days = 500/day -> empty in 10 days; the milestone is due in 20.
    const brief = await service(release(20, { agents: [root(5_000)] })).execSummary("PVT_1");
    expect(brief.spend.burnPerDay).toBe(500);
    expect(brief.spend.usedTokens).toBe(5_000);
    expect(brief.spend.totalTokens).toBe(10_000);
    expect(brief.spend.projectedExhaustionAt).toBe(fromNow(10 * DAY));
    expect(brief.spend.runsOutBeforeDue).toBe(true);
    expect(brief.verdict).toBe("at_risk");
    expect(brief.reasons.join(" ")).toMatch(/budget runs out/);
    expect(brief.caveats.join(" ")).toMatch(/linear/);
  });

  it("does not warn when the budget outlasts the due date", async () => {
    const brief = await service(release(8, { agents: [root(5_000)] })).execSummary("PVT_1");
    expect(brief.spend.runsOutBeforeDue).toBe(false);
    expect(brief.verdict).toBe("on_track");
  });

  it("measures burn, cost per closed item and trends from recorded history", async () => {
    const series = [
      digest("2026-11-30", {
        closedToday: 2,
        counts: { open: 10, closed: 5, inProgress: 2, inReview: 1, blocked: 0, ready: 3 },
        budgets: [{ ownerId: "root", usedTokens: 1_000, totalTokens: 10_000 }],
        milestones: [
          {
            number: 1,
            title: "v1",
            open: 6,
            closed: 14,
            forecastAt: "2026-12-20T00:00:00.000Z",
            verdict: "on_track",
          },
        ],
      }),
      digest("2026-12-07", {
        closedToday: 3,
        counts: { open: 12, closed: 6, inProgress: 2, inReview: 1, blocked: 0, ready: 3 },
        budgets: [{ ownerId: "root", usedTokens: 3_000, totalTokens: 10_000 }],
        milestones: [
          {
            number: 1,
            title: "v1",
            open: 6,
            closed: 14,
            forecastAt: "2026-12-23T00:00:00.000Z",
            verdict: "at_risk",
          },
        ],
      }),
    ];
    const brief = await service(release(40, { agents: [root(3_000)] }), {
      history: { series: async () => series },
    }).execSummary("PVT_1");
    expect(brief.spend.burnPerDay).toBe(286); // 2000 tokens over 7 days
    expect(brief.spend.costPerClosedItem).toBe(400); // 2000 tokens / 5 closed items
    expect(brief.trend).toEqual({ slipDaysDelta7d: 3, scopeAdded7d: 3, throughputDelta7d: 7 });
    expect(brief.spend.runsOutBeforeDue).toBe(true); // 7000 left at 286/day = 24 days < 40
    expect(brief.caveats.join(" ")).not.toMatch(/Trends need/);
  });

  it("takes the burn and run-out date from the recorded digest series, not the owner's linear rate", async () => {
    // Spend accelerates: 1000 -> 1200 -> 3000 over 4 days = 500/day measured. The owner's own
    // linear rate (3000 tokens over 10 days = 300/day) would say otherwise.
    const series = [
      digest("2026-12-03", {
        budgets: [{ ownerId: "root", usedTokens: 1_000, totalTokens: 10_000 }],
      }),
      digest("2026-12-05", {
        budgets: [{ ownerId: "root", usedTokens: 1_200, totalTokens: 10_000 }],
      }),
      digest("2026-12-07", {
        budgets: [{ ownerId: "root", usedTokens: 3_000, totalTokens: 10_000 }],
      }),
    ];
    const brief = await service(release(20, { agents: [root(3_000)] }), {
      history: { series: async () => series },
    }).execSummary("PVT_1");
    expect(brief.spend.burnPerDay).toBe(500);
    expect(brief.spend.projectedExhaustionAt).toBe(fromNow((7_000 / 500) * DAY));
    expect(brief.caveats.join(" ")).not.toMatch(/linear/);
  });

  it("falls back to the linear burn with a caveat when history holds under two days", async () => {
    const series = [
      digest("2026-12-07", {
        budgets: [{ ownerId: "root", usedTokens: 3_000, totalTokens: 10_000 }],
      }),
    ];
    const brief = await service(release(20, { agents: [root(3_000)] }), {
      history: { series: async () => series },
    }).execSummary("PVT_1");
    expect(brief.spend.burnPerDay).toBe(300);
    expect(brief.caveats.join(" ")).toMatch(/linear/);
  });

  it("does not drop a budget owner without history from the burn: it falls back to that owner's own rate", async () => {
    // root: 2000 tokens over the 4 recorded days = 500/day. b has no recorded day: 2000 used in
    // 10 days = 200/day. Leaving b out would claim 500/day and push the runs-out date later.
    const series = [
      digest("2026-12-03", {
        budgets: [{ ownerId: "root", usedTokens: 1_000, totalTokens: 10_000 }],
      }),
      digest("2026-12-07", {
        budgets: [{ ownerId: "root", usedTokens: 3_000, totalTokens: 10_000 }],
      }),
    ];
    const other = { ...root(2_000), id: "b", name: "b" } as Agent;
    const brief = await service(release(40, { agents: [root(3_000), other] }), {
      history: { series: async () => series },
    }).execSummary("PVT_1");
    expect(brief.spend.burnPerDay).toBe(700);
    // 15000 tokens left at 700/day is about 21 days, not the 30 days 500/day would give.
    expect(brief.spend.projectedExhaustionAt).toBe(fromNow((15_000 / 700) * DAY));
    expect(brief.caveats.join(" ")).toMatch(
      /measured from history for 1 of 2 budget owners; the other 1 use a linear rate/
    );
  });

  it("says history is missing instead of inventing a trend or a cost per item", async () => {
    const brief = await service(release(10, { agents: [root(100)] })).execSummary("PVT_1");
    expect(brief.trend).toBeUndefined();
    expect(brief.spend.costPerClosedItem).toBeUndefined();
    const text = brief.caveats.join(" ");
    expect(text).toMatch(/History is not available/);
    expect(text).toMatch(/Cost per closed item/);
  });

  it("is unknown, not a guess, when the snapshot is truncated", async () => {
    const brief = await service(
      release(10, { truncation: { items: true, notes: ["capped"] } })
    ).execSummary("PVT_1");
    expect(brief.verdict).toBe("unknown");
    expect(brief.snapshot.complete).toBe(false);
  });

  it("is unknown when there is no open milestone", async () => {
    const brief = await service(snap()).execSummary("PVT_1");
    expect(brief.verdict).toBe("unknown");
    expect(brief.milestone).toBeUndefined();
    expect(brief.caveats.join(" ")).toMatch(/No open milestone/);
  });

  it("carries the decisions exec-role insights ask for", async () => {
    const list = vi.fn(async () => ({
      items: [withDecision("Accept a 3 day slip?"), { id: "x" } as unknown as Insight],
    }));
    const brief = await service(release(10), { insights: { list } }).execSummary("PVT_1");
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ role: "exec" }));
    expect(brief.decisions.map((d) => d.question)).toEqual(["Accept a 3 day slip?"]);
    expect(brief.reasons.join(" ")).toMatch(/1 decision waiting/);
  });

  it("caps the reasons at three", async () => {
    const s = release(20, {
      agents: [root(5_000)],
      milestones: [
        {
          number: 1,
          title: "v1",
          state: "open",
          openIssues: 6,
          closedIssues: 14,
          dueOn: fromNow(20 * DAY),
        },
        {
          number: 2,
          title: "late",
          state: "open",
          openIssues: 2,
          closedIssues: 0,
          dueOn: ago(2 * DAY),
        },
      ],
    });
    const list = async () => ({ items: [withDecision("Cut scope?")] });
    const brief = await service(s, { insights: { list } }).execSummary("PVT_1");
    expect(brief.reasons).toHaveLength(3);
  });
});

describe("BriefService.standup", () => {
  const previous = digest("2026-12-06", {
    insights: [
      { id: "stalled_item:issue:#7", type: "stalled_item", severity: "high", score: 60 },
      { id: "budget_exhausted:agent:a1", type: "budget_exhausted", severity: "high", score: 70 },
    ],
  });
  const today = digest("2026-12-07", {
    insights: [
      { id: "stalled_item:issue:#8", type: "stalled_item", severity: "high", score: 60 },
      { id: "budget_exhausted:agent:a1", type: "budget_exhausted", severity: "high", score: 70 },
      {
        id: "milestone_at_risk:milestone:1",
        type: "milestone_at_risk",
        severity: "high",
        score: 80,
      },
    ],
  });
  const board = snap({
    items: [
      item(1, { state: "closed", closedAt: ago(2 * HOUR) }),
      item(2, { state: "closed", closedAt: ago(3 * DAY) }),
      item(3, { blockedBy: [{ number: 9, state: "open" }], updatedAt: ago(HOUR) }),
      item(5, { blockedBy: [{ number: 9, state: "open" }], updatedAt: ago(10 * DAY) }),
      item(4, {
        agentStatus: "review",
        reviewState: "awaiting_review",
        reviewRequestedAt: ago(5 * HOUR),
      }),
      item(7),
      item(8),
      item(9),
    ],
  });

  it("reports what changed since the previous recorded day", async () => {
    const brief = await service(board, {
      history: { series: async () => [today, previous] },
    }).standup("PVT_1");
    expect(brief.since).toBe(previous.generatedAt);
    expect(brief.shipped.map((r) => r.number)).toEqual([1]);
    expect(brief.newlyBlocked.map((r) => r.number)).toEqual([3]);
    expect(brief.inReview).toHaveLength(1);
    expect(brief.inReview[0]?.title).toContain("in review 5h");
    expect(brief.newRisks.map((r) => r.number)).toEqual([8]);
    expect(brief.newRisks[0]?.title).toBe("[stalled_item] Item 8");
    expect(brief.resolvedRisks.map((r) => r.number)).toEqual([7]);
    // The milestone risk is not a task: counted, not invented as one.
    expect(brief.caveats.join(" ")).toMatch(/1 risk concern/);
  });

  it("falls back to the last 24 hours and says so when no day is recorded", async () => {
    const brief = await service(board).standup("PVT_1");
    expect(brief.since).toBe(ago(DAY));
    expect(brief.shipped.map((r) => r.number)).toEqual([1]);
    expect(brief.newRisks).toEqual([]);
    expect(brief.caveats.join(" ")).toMatch(/last 24 hours/);
  });

  it("does not compare risks without today's digest", async () => {
    const brief = await service(board, { history: { series: async () => [previous] } }).standup(
      "PVT_1"
    );
    expect(brief.since).toBe(previous.generatedAt);
    expect(brief.newRisks).toEqual([]);
    expect(brief.caveats.join(" ")).toMatch(/Today has no recorded digest/);
  });

  it("lists the decisions PM-role insights ask for", async () => {
    const list = vi.fn(async () => ({ items: [withDecision("Pull #4 into the sprint?")] }));
    const brief = await service(board, { insights: { list } }).standup("PVT_1");
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ role: "pm" }));
    expect(brief.decisionsNeeded.map((d) => d.question)).toEqual(["Pull #4 into the sprint?"]);
  });
});

describe("BriefService.sprintHealth groups", () => {
  const start = new Date(NOW.getTime() - 5 * DAY).toISOString().slice(0, 10);
  const sprint = { iterationId: "IT_1", title: "S1", startDate: start, durationDays: 10 };
  const inSprint = (n: number, over: Partial<Item> = {}) => item(n, { sprint, ...over });
  const sprintSnap = snap({
    iterations: [{ id: "IT_1", title: "S1", startDate: start, durationDays: 10, done: false }],
    items: [
      inSprint(1, { state: "closed", closedAt: ago(DAY) }),
      inSprint(2, { blockedBy: [{ number: 3, state: "open" }], updatedAt: ago(2 * DAY) }),
      inSprint(3, {
        blockedBy: [{ number: 4, state: "open" }],
        claimedBy: "w2",
        updatedAt: ago(DAY),
      }),
      inSprint(4, { claimedBy: "agentX", agentStatus: "in_progress", updatedAt: ago(HOUR) }),
      inSprint(5),
      inSprint(6, {
        agentStatus: "review",
        reviewState: "awaiting_review",
        reviewRequestedAt: ago(6 * HOUR),
        claimedBy: "w3",
      }),
      inSprint(7, { claimedBy: "w4", updatedAt: ago(3 * DAY), heartbeat: ago(3 * DAY) }),
      inSprint(8, { claimedBy: "a9", agentStatus: "blocked", updatedAt: ago(5 * HOUR) }),
    ],
  });

  it("puts every open item in one group with its age and owner", async () => {
    const { health } = await service(sprintSnap).sprintHealth("PVT_1");
    const g = health.groups;
    expect(g?.blocked.map((i) => i.number)).toEqual([2, 3, 8]);
    expect(g?.blocked[0]).toMatchObject({ ageHours: 48, reason: "blocked by #3" });
    expect(g?.unclaimed.map((i) => i.number)).toEqual([5]);
    expect(g?.inReview).toEqual([expect.objectContaining({ number: 6, owner: "w3", ageHours: 6 })]);
    expect(g?.idle.map((i) => i.number)).toEqual([7]);
    expect(g?.inProgress.map((i) => i.number)).toEqual([4]);
    const listed = Object.values(g ?? {}).flat().length;
    expect(listed).toBe(7); // the closed item is not an open item
  });

  it("folds blocked work by root cause, naming the root's owner", async () => {
    const { health } = await service(sprintSnap).sprintHealth("PVT_1");
    const rows = health.blockedByCause ?? [];
    // #2 waits on #3 which waits on #4: one root, two blocked items.
    expect(rows[0]).toMatchObject({ cause: "dependency", root: "#4", owner: "agentX" });
    expect(rows[0]?.blocked.map((b) => b.number)).toEqual([2, 3]);
    expect(rows).toContainEqual(
      expect.objectContaining({ cause: "agent_blocked", root: "a9", owner: "a9" })
    );
    expect(rows).toContainEqual(expect.objectContaining({ cause: "review", root: "#6" }));
  });

  it("keeps the sprint goal on the health, once", async () => {
    const brief = await service(sprintSnap, {
      sprintGoal: async () => "Ship checkout",
    }).sprintHealth("PVT_1");
    expect(brief.health.goal).toBe("Ship checkout");
    expect("goal" in brief).toBe(false);
  });
});

describe("BriefService.releaseReadiness gates", () => {
  const pr = (number: number, linked: number, over: object = {}) => ({
    number,
    title: `PR ${number}`,
    url: `https://github.com/o/r/pull/${number}`,
    state: "open" as const,
    isDraft: false,
    createdAt: ago(DAY),
    updatedAt: ago(DAY),
    reviewDecision: "approved" as const,
    ciState: "success" as const,
    linkedIssueNumbers: [linked],
    ...over,
  });
  const scope = (n: number, priority: string | undefined, ageDays: number) =>
    item(n, {
      milestoneNumber: 1,
      ...(priority ? { priority } : {}),
      createdAt: ago(ageDays * DAY),
    });
  const board = snap({
    milestones: [
      {
        number: 1,
        title: "v1",
        state: "open",
        openIssues: 7,
        closedIssues: 0,
        dueOn: fromNow(5 * DAY),
      },
    ],
    items: [
      scope(10, "P2", 30),
      scope(11, "P0", 5),
      scope(12, "P0", 20),
      scope(13, "P1", 10),
      scope(14, undefined, 90),
      scope(15, "P3", 15),
      scope(16, "P1", 40),
    ],
    pullRequests: [
      pr(101, 11, { ciState: "failure" }),
      pr(102, 12, { reviewDecision: "review_required" }),
    ],
  });

  it("lists the top five scope blockers by priority then age, and counts the rest", async () => {
    const { readiness } = await service(board).releaseReadiness("PVT_1", 1);
    const gate = (name: string) => readiness.gates?.find((g) => g.gate === name);
    expect(gate("scope")?.status).toBe("fail");
    expect(gate("scope")?.blockers.map((b) => b.ref)).toEqual(["#12", "#11", "#16", "#13", "#10"]);
    expect(gate("scope")?.more).toBe(2);
    expect(gate("ci")?.blockers.map((b) => b.ref)).toEqual(["#101"]);
    expect(gate("ci")?.blockers[0]?.priority).toBe("P0");
    expect(gate("review")?.blockers.map((b) => b.ref)).toEqual(["#102"]);
    // The flat list stays as it was: no gate metadata leaks into it.
    expect(readiness.blocking.every((b) => !("priority" in b) && !("ageHours" in b))).toBe(true);
  });

  it("passes a gate with no blockers, and leaves it unknown when the read was capped", async () => {
    const clean = snap({
      milestones: [{ number: 1, title: "v1", state: "open", openIssues: 0, closedIssues: 1 }],
      items: [item(1, { milestoneNumber: 1, state: "closed", closedAt: ago(DAY) })],
    });
    const ok = await service(clean).releaseReadiness("PVT_1", 1);
    expect(ok.readiness.gates?.map((g) => g.status)).toEqual(["pass", "pass", "pass", "pass"]);
    const capped = await service({
      ...clean,
      meta: { ...clean.meta, truncation: { ...clean.meta.truncation, items: true } },
    }).releaseReadiness("PVT_1", 1);
    expect(capped.readiness.gates?.map((g) => g.status)).toEqual([
      "unknown",
      "unknown",
      "unknown",
      "unknown",
    ]);
  });

  it("judges the nearest-due open milestone when none is named, and says which", async () => {
    const brief = await service(board).releaseReadiness("PVT_1");
    expect(brief.readiness.milestone).toBe("v1");
    expect(brief.caveats[0]).toMatch(/nearest-due open milestone "v1"/);
  });

  it("has nothing to judge, and no verdict of ready, without an open milestone", async () => {
    const brief = await service(snap()).releaseReadiness("PVT_1");
    expect(brief.readiness.verdict).toBe("unknown");
    expect(brief.readiness.ready).toBe(false);
  });
});

describe("BriefService.backlogHealth", () => {
  const board = snap({
    items: [
      item(1, { updatedAt: ago(40 * DAY) }),
      item(2, { priority: "P1", points: 3, milestoneNumber: 1, updatedAt: ago(DAY) }),
      item(3, { state: "closed", closedAt: ago(DAY) }),
      item(4, { claimedBy: "a" }),
      item(5, { labels: ["prd"] }),
      item(6, {
        priority: "P2",
        parentNumber: 2,
        blockedBy: [{ number: 2, state: "open" }],
        updatedAt: ago(DAY),
      }),
    ],
  });

  it("counts each problem on unstarted open work only", async () => {
    const brief = await service(board).backlogHealth("PVT_1");
    expect(brief.total).toBe(3);
    expect(brief.counts).toEqual({ unprioritized: 1, unestimated: 2, stale: 1, orphaned: 1 });
    expect(brief.top.unestimated.map((r) => r.number).sort()).toEqual([1, 6]);
    expect(brief.nextActions.length).toBe(4);
  });

  it("calls the counts lower bounds when the item list was capped", async () => {
    const brief = await service({
      ...board,
      meta: { ...board.meta, truncation: { ...board.meta.truncation, items: true } },
    }).backlogHealth("PVT_1");
    expect(brief.caveats.join(" ")).toMatch(/lower bound/);
  });
});

describe("BriefService.prdFunnel", () => {
  const prd = (number: number, over: object = {}) => ({
    number,
    title: `PRD ${number}`,
    url: `https://github.com/o/r/issues/${number}`,
    createdAt: ago(10 * DAY),
    subIssueCount: 0,
    referencingIssueCount: 0,
    ...over,
  });
  const board = snap({
    prds: [
      prd(53, { subIssueCount: 1 }),
      prd(52, { subIssueCount: 2 }),
      prd(51, { subIssueCount: 3 }),
      prd(50),
    ],
    items: [
      item(61, { parentNumber: 51 }),
      item(62, { parentNumber: 51 }),
      item(71, { parentNumber: 52, state: "closed", closedAt: ago(DAY) }),
      item(72, { parentNumber: 52, claimedBy: "a" }),
      item(81, { parentNumber: 53, state: "closed", closedAt: ago(DAY) }),
    ],
  });

  it("stages each PRD from its tasks, earliest stage first", async () => {
    const brief = await service(board).prdFunnel("PVT_1");
    expect(brief.prds.map((p) => `${p.number}:${p.stage}`)).toEqual([
      "50:drafted",
      "51:materialized",
      "52:in_progress",
      "53:done",
    ]);
    expect(brief.prds[2]?.tasks).toEqual({ total: 2, open: 1, closed: 1 });
    // PRD 51 reports 3 sub-issues but only 2 are on the board.
    expect(brief.prds[1]?.tasks).toEqual({ total: 3, open: 3, closed: 0 });
    expect(brief.caveats.join(" ")).toMatch(/not on the board snapshot/);
  });

  it("says PRDs were not read rather than reporting an empty funnel", async () => {
    const brief = await service(snap()).prdFunnel("PVT_1");
    expect(brief.prds).toEqual([]);
    expect(brief.caveats.join(" ")).toMatch(/PRD issues were not read/);
  });
});
