import { describe, expect, it } from "vitest";
import {
  AgentScorecardsSchema,
  AuditSummarySchema,
  BacklogHealthSchema,
  BottlenecksSchema,
  buildAgentScorecards,
  buildAssignmentPlan,
  buildAuditSummary,
  buildBacklogHealth,
  buildCapacity,
  buildExecSummary,
  buildPrdFunnel,
  buildReleaseGates,
  buildReleaseReadiness,
  buildSetupReadiness,
  buildStandup,
  buildTrends,
  CapacitySchema,
  CriticalPathSchema,
  criticalPath,
  cycleTimePercentiles,
  ExecSummarySchema,
  groupBlockedByCause,
  PrdFunnelSchema,
  percentile,
  prdStage,
  ReleaseReadinessSchema,
  SetupReadinessSchema,
  SprintHealthSchema,
  StandupSchema,
  TrendsSchema,
  timeInStage,
} from "../../../../domain/briefs";

const NOW = new Date("2026-12-16T00:00:00Z");
const at = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString();
const ref = (n: number, owner?: string) => ({
  number: n,
  title: `Task ${n}`,
  url: `https://github.com/o/r/issues/${n}`,
  ...(owner ? { owner } : {}),
});

describe("criticalPath", () => {
  it("returns the longest estimate-weighted chain, not the longest by hop count", () => {
    // a(1) -> b(1) -> c(1) is 3 hops / 3 points; d(8) -> c is 2 hops / 9 points.
    const r = criticalPath(
      [
        { id: "a", estimate: 1 },
        { id: "b", estimate: 1 },
        { id: "c", estimate: 1 },
        { id: "d", estimate: 8 },
      ],
      [
        { blocker: "a", blocked: "b" },
        { blocker: "b", blocked: "c" },
        { blocker: "d", blocked: "c" },
      ]
    );
    expect(r.path).toEqual(["d", "c"]);
    expect(r.totalEstimate).toBe(9);
    expect(r.cycles).toEqual([]);
  });

  it("reports a cycle, leaves its members off the path, and terminates", () => {
    const r = criticalPath(
      [
        { id: "x", estimate: 5 },
        { id: "y", estimate: 5 },
        { id: "z", estimate: 2 },
        { id: "ok", estimate: 3 },
      ],
      [
        { blocker: "x", blocked: "y" },
        { blocker: "y", blocked: "x" },
        { blocker: "y", blocked: "z" },
      ]
    );
    expect(r.cycles).toEqual([["x", "y"]]);
    expect(r.path).toEqual(["ok"]);
    expect(r.totalEstimate).toBe(3);
  });

  it("flags self-blocking and counts unestimated items as 1", () => {
    const r = criticalPath(
      [{ id: "s" }, { id: "t" }, { id: "u" }],
      [
        { blocker: "s", blocked: "s" },
        { blocker: "t", blocked: "u" },
        { blocker: "ghost", blocked: "u" },
      ]
    );
    expect(r.cycles).toEqual([["s"]]);
    expect(r.path).toEqual(["t", "u"]);
    expect(r.totalEstimate).toBe(2);
    expect(r.unestimated).toEqual(["s", "t", "u"]);
  });

  it("is empty for no items", () => {
    expect(criticalPath([], [])).toEqual({
      path: [],
      totalEstimate: 0,
      cycles: [],
      unestimated: [],
    });
  });
});

describe("percentiles", () => {
  it("uses nearest rank", () => {
    const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(ten, 50)).toBe(5);
    expect(percentile(ten, 85)).toBe(9);
    expect(percentile(ten, 95)).toBe(10);
    expect(percentile([], 50)).toBeUndefined();
  });

  it("cycle time: created basis, skips unusable items", () => {
    const items = [10, 20, 30, 40].map((h) => ({ createdAt: at(h + 5), closedAt: at(5) }));
    const r = cycleTimePercentiles([
      ...items,
      { createdAt: at(1) }, // never closed
      { createdAt: at(1), closedAt: at(9) }, // closed before it started
    ]);
    expect(r).toMatchObject({
      basis: "created",
      count: 4,
      skipped: 2,
      p50Hours: 20,
      p85Hours: 40,
      p95Hours: 40,
    });
  });

  it("cycle time: claimed basis ignores createdAt", () => {
    const r = cycleTimePercentiles(
      [
        { createdAt: at(1000), claimedAt: at(6), closedAt: at(0) },
        { createdAt: at(1000), closedAt: at(0) },
      ],
      "claimed"
    );
    expect(r).toMatchObject({ basis: "claimed", count: 1, skipped: 1, p50Hours: 6 });
  });
});

describe("timeInStage", () => {
  const item = (id: string, steps: Array<[string, number]>) => ({
    id,
    transitions: steps.map(([status, h]) => ({ status, enteredAt: at(h) })),
  });

  it("finds the slowest stage and the rework rate", () => {
    const r = timeInStage(
      [
        item("1", [
          ["Todo", 100],
          ["In Progress", 90],
          ["In Review", 80],
          ["Done", 10],
        ]),
        item("2", [
          ["Todo", 50],
          ["In Progress", 48],
          ["In Review", 30],
          ["In Progress", 20],
          ["In Review", 10],
          ["Done", 5],
        ]),
        item("3", [
          ["Todo", 20],
          ["In Progress", 10],
        ]),
      ],
      NOW
    );
    const review = r.stages.find((s) => s.status === "In Review");
    expect(review?.count).toBe(3);
    // 1: 80->10 = 70h; 2: 30->20 = 10h and 10->5 = 5h
    expect(review?.p50Hours).toBe(10);
    expect(r.worstStage?.status).toBe("In Review");
    expect(r.stages.find((s) => s.status === "Done")).toBeUndefined();
    // item 3's open stage runs to now: In Progress 10h
    expect(r.stages.find((s) => s.status === "In Progress")?.count).toBe(4);
    expect(r.reworkRate).toBeCloseTo(1 / 3);
    expect(BottlenecksSchema.safeParse(r).success).toBe(true);
  });

  it("is empty without transitions", () => {
    expect(timeInStage([{ id: "1", transitions: [] }], NOW)).toEqual({ stages: [] });
  });
});

describe("brief schemas parse representative fixtures", () => {
  const next = {
    tool: "analytics",
    args: { action: "x" },
    effect: "read" as const,
    reason: "look",
  };

  it("exec summary: derives slip and exhaustion, caps reasons at 3", () => {
    const s = buildExecSummary({
      verdict: "at_risk",
      headline: "v2 slips 4 days",
      reasons: ["a", "b", "c", "d"],
      milestone: {
        number: 3,
        title: "v2",
        dueOn: "2026-12-20T00:00:00Z",
        forecastAt: "2026-12-24T00:00:00Z",
      },
      spend: { usedTokens: 10, totalTokens: 100, projectedExhaustionAt: "2026-12-18T00:00:00Z" },
      decisions: [
        {
          question: "Cut scope?",
          options: [{ label: "Cut", consequence: "ships on time", next }],
          owner: { role: "exec" },
        },
      ],
    });
    expect(s.reasons).toHaveLength(3);
    expect(s.milestone?.slipDays).toBe(4);
    expect(s.spend.runsOutBeforeDue).toBe(true);
    expect(ExecSummarySchema.safeParse(s).success).toBe(true);
  });

  it("standup: a shipped issue is not also blocked or in review", () => {
    const s = buildStandup({
      since: NOW.toISOString(),
      shipped: [ref(1), ref(1)],
      newlyBlocked: [ref(1), ref(2)],
      newRisks: [],
      resolvedRisks: [],
      inReview: [ref(1), ref(3, "bot")],
      decisionsNeeded: [],
    });
    expect(s.shipped.map((r) => r.number)).toEqual([1]);
    expect(s.newlyBlocked.map((r) => r.number)).toEqual([2]);
    expect(s.inReview.map((r) => r.number)).toEqual([3]);
    expect(StandupSchema.safeParse(s).success).toBe(true);
  });

  it("capacity: names the mismatches", () => {
    const c = buildCapacity({
      demand: [{ priority: "P0", readyCount: 3, labels: ["db", "ui"] }],
      supply: [{ role: "worker", idleAgents: 1, agentIds: ["a1"], capabilities: ["ui"] }],
      unassignable: [ref(9)],
    });
    expect(c.gaps).toEqual(['Ready work labelled "db" has no idle agent with that capability.']);
    expect(CapacitySchema.safeParse(c).success).toBe(true);
    expect(
      buildCapacity({ demand: [{ priority: "P1", readyCount: 2, labels: [] }], supply: [] }).gaps[0]
    ).toMatch(/no idle agent/);
  });

  it("assignment plan: one proposal per agent and per issue, best first", () => {
    const p = buildAssignmentPlan({
      proposals: [
        { agentId: "a", issue: ref(1), score: 1, reason: "r" },
        { agentId: "a", issue: ref(2), score: 5, reason: "r" },
        { agentId: "b", issue: ref(2), score: 4, reason: "r" },
        { agentId: "b", issue: ref(3), score: 3, reason: "r" },
      ],
      rebalance: [],
    });
    expect(p.proposals.map((x) => `${x.agentId}:${x.issue.number}`)).toEqual(["a:2", "b:3"]);
  });

  it("scorecards, trends, ops, backlog, funnel", () => {
    const sc = buildAgentScorecards(
      [
        {
          agentId: "a",
          name: "A",
          role: "worker",
          health: "working",
          closed: 1,
          mergedPrs: 1,
          reworkCount: 0,
          tokensUsed: 5,
        },
        {
          agentId: "b",
          name: "B",
          role: "worker",
          health: "working",
          closed: 4,
          mergedPrs: 2,
          reworkCount: 1,
          tokensUsed: 9,
        },
      ],
      { from: at(168), to: NOW.toISOString(), days: 7 }
    );
    expect(sc.agents[0]?.agentId).toBe("b");
    expect(AgentScorecardsSchema.safeParse(sc).success).toBe(true);

    const tr = buildTrends(4, [
      { day: "2026-12-14", open: 8, closed: 2, throughput: 4 },
      { day: "2026-12-12", open: 10, closed: 0, throughput: 2 },
      { day: "2026-12-13", open: 9, closed: 1, throughput: 2 },
      { day: "2026-12-15", open: 5, closed: 5, throughput: 6 },
    ]);
    expect(tr.series[0]?.day).toBe("2026-12-12");
    expect(tr.deltas).toEqual({ open: -5, throughput: 3 });
    expect(TrendsSchema.safeParse(tr).success).toBe(true);

    const setup = buildSetupReadiness([
      { capability: "events", status: "ready", findingIds: ["x"] },
      {
        capability: "dashboard",
        status: "unavailable",
        findingIds: ["d1"],
        fix: "set DASHBOARD_TOKEN",
      },
    ]);
    expect(setup.capabilities.map((c) => c.capability)).toEqual(["dashboard", "events"]);
    expect(setup.capabilities[1]?.findingIds).toEqual([]);
    expect(SetupReadinessSchema.safeParse(setup).success).toBe(true);

    const audit = buildAuditSummary(
      [
        {
          actor: "a",
          tool: "agent_work",
          action: "checkout_task",
          outcome: "refused",
          code: "BUDGET",
        },
        {
          actor: "a",
          tool: "agent_work",
          action: "checkout_task",
          outcome: "refused",
          code: "BUDGET",
        },
        { actor: "b", tool: "system", outcome: "error", code: "IO" },
        { actor: "b", tool: "system", outcome: "ok" },
      ],
      { from: at(24), to: NOW.toISOString() }
    );
    expect(audit.refusals).toEqual([{ key: "agent_work.checkout_task: BUDGET", count: 2 }]);
    expect(audit.errors).toEqual([{ key: "system: IO", count: 1 }]);
    expect(audit.byActor).toEqual([
      { key: "a", count: 2 },
      { key: "b", count: 2 },
    ]);
    expect(AuditSummarySchema.safeParse(audit).success).toBe(true);

    const backlog = buildBacklogHealth(
      [
        { ref: ref(1), priority: "P1", estimate: 2, updatedAt: at(24), attached: true },
        { ref: ref(2), updatedAt: at(24 * 60), attached: false },
      ],
      NOW
    );
    expect(backlog.counts).toEqual({ unprioritized: 1, unestimated: 1, stale: 1, orphaned: 1 });
    expect(BacklogHealthSchema.safeParse(backlog).success).toBe(true);

    expect(
      prdStage({
        tasksGenerated: false,
        tasks: { total: 0, open: 0, closed: 0 },
        anyStarted: false,
      })
    ).toBe("drafted");
    expect(
      prdStage({ tasksGenerated: true, tasks: { total: 0, open: 0, closed: 0 }, anyStarted: false })
    ).toBe("tasks_generated");
    expect(
      prdStage({ tasksGenerated: true, tasks: { total: 3, open: 3, closed: 0 }, anyStarted: false })
    ).toBe("materialized");
    expect(
      prdStage({ tasksGenerated: true, tasks: { total: 3, open: 2, closed: 1 }, anyStarted: false })
    ).toBe("in_progress");
    expect(
      prdStage({ tasksGenerated: true, tasks: { total: 3, open: 0, closed: 3 }, anyStarted: true })
    ).toBe("done");
    const funnel = buildPrdFunnel([
      { number: 2, title: "b", stage: "done", tasks: { total: 1, open: 0, closed: 1 } },
      { number: 1, title: "a", stage: "drafted", tasks: { total: 0, open: 0, closed: 0 } },
    ]);
    expect(funnel.prds[0]?.number).toBe(1);
    expect(PrdFunnelSchema.safeParse(funnel).success).toBe(true);
  });

  it("critical path brief shape parses", () => {
    expect(
      CriticalPathSchema.safeParse({
        path: [ref(1)],
        totalEstimate: 3,
        unit: "points",
        cycles: [],
        unestimated: [],
      }).success
    ).toBe(true);
  });
});

describe("sprint health and release readiness additions", () => {
  it("sprint health stays valid without the new fields and accepts them", () => {
    const base = {
      sprint: { id: "s", title: "S", startsAt: at(48), endsAt: at(-48) },
      unit: "items",
      verdict: "on_track",
      rationale: "ok",
      scope: 4,
      completed: 2,
      remaining: 2,
      burndown: { idealRemaining: 2, delta: 0, verdict: "on_track" },
      daysLeft: 2,
      projectedSpill: 0,
    };
    expect(SprintHealthSchema.safeParse(base).success).toBe(true);
    const item = { number: 1, title: "t", ageHours: 3, reason: "waits on #2" };
    const rows = groupBlockedByCause([
      { cause: "dependency", root: "#2", blocked: ref(1) },
      { cause: "dependency", root: "#2", blocked: ref(1) },
      { cause: "dependency", root: "#2", blocked: ref(3) },
      { cause: "ci_red", root: "PR #9", blocked: ref(4) },
    ]);
    expect(rows.map((r) => [r.root, r.blocked.length])).toEqual([
      ["#2", 2],
      ["PR #9", 1],
    ]);
    expect(
      SprintHealthSchema.safeParse({
        ...base,
        goal: "Ship it",
        groups: { blocked: [item], unclaimed: [], inReview: [], idle: [], inProgress: [] },
        blockedByCause: rows,
      }).success
    ).toBe(true);
  });

  it("release gates: top 5 by priority then age, pass/fail/unknown", () => {
    const blockers = [
      ...[0, 1, 2, 3, 4, 5, 6].map((n) => ({
        kind: "open_issue" as const,
        ref: `#${n}`,
        reason: "open",
        priority: n === 6 ? "P0" : "P2",
        ageHours: n,
      })),
      { kind: "failing_ci" as const, ref: "main", reason: "red" },
    ];
    const gates = buildReleaseGates(blockers);
    const scope = gates.find((g) => g.gate === "scope");
    expect(scope?.status).toBe("fail");
    expect(scope?.blockers.map((b) => b.ref)).toEqual(["#6", "#5", "#4", "#3", "#2"]);
    expect(scope?.more).toBe(2);
    expect(gates.find((g) => g.gate === "ci")?.status).toBe("fail");
    expect(gates.find((g) => g.gate === "review")?.status).toBe("pass");
    expect(buildReleaseGates([], false).every((g) => g.status === "unknown")).toBe(true);

    const r = buildReleaseReadiness(blockers, NOW, "v2", true, gates);
    expect(ReleaseReadinessSchema.safeParse(r).success).toBe(true);
    expect(ReleaseReadinessSchema.safeParse(buildReleaseReadiness([], NOW)).success).toBe(true);
  });
});
