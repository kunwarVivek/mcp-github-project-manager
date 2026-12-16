import { describe, expect, it } from "vitest";
import type { AgentScorecard } from "../../../../src/domain/briefs";
import type { ReviewQueueItem } from "../../../../src/domain/briefs/types";
import type { Insight } from "../../../../src/domain/insights";
import {
  bottleneckModel,
  capacityModel,
  scorecardRows,
  TEAM_VERDICT,
  teamHealth,
} from "../../../../ui/src/lib/em";
import {
  collectDecisions,
  EXEC_VERDICT,
  execGateRows,
  milestoneForecast,
  readinessVerdict,
  spendModel,
  trendRows,
  undecidedInsights,
} from "../../../../ui/src/lib/exec";
import {
  assignmentModel,
  criticalPathModel,
  dispatchVerdict,
  forecastRows,
  staleModel,
} from "../../../../ui/src/lib/orchestrator";
import {
  backlogRows,
  blockedCauseViews,
  gateModels,
  issueNumberOf,
  prdStages,
  sprintGroupViews,
  standupSections,
  standupSummary,
} from "../../../../ui/src/lib/pm";
import {
  breachView,
  orderPreventiveFirst,
  splitPreventive,
} from "../../../../ui/src/lib/preventive";
import { reviewRows, reviewVerdict, slaBand } from "../../../../ui/src/lib/reviewer";

const NOW = new Date("2026-12-16T12:00:00Z");
const hoursFromNow = (h: number) => new Date(NOW.getTime() + h * 3_600_000).toISOString();

function insight(over: Partial<Insight> & { type: Insight["type"] }): Insight {
  return {
    id: over.id ?? `${over.type}-1`,
    family: "delivery_risk",
    severity: "medium",
    score: 50,
    headline: over.type,
    evidence: [],
    subject: { kind: "project", ref: "P1" },
    relatedSubjects: [],
    roles: ["pm"],
    next: [{ tool: "insights", args: { action: "list" }, effect: "read", reason: "look" }],
    firstSeenAt: hoursFromNow(-5),
    ...over,
  } as Insight;
}

describe("preventive-first ordering", () => {
  const items = [
    insight({ id: "r1", type: "blocked_chain" }),
    insight({
      id: "p-late",
      type: "claim_at_risk",
      forecast: { breachAt: hoursFromNow(10), confidence: "high" },
    }),
    insight({ id: "r2", type: "stalled_item" }),
    insight({ id: "p-none", type: "scope_creep" }),
    insight({
      id: "p-soon",
      type: "agent_stale_soon",
      forecast: { breachAt: hoursFromNow(1), confidence: "high" },
    }),
  ];

  it("puts forecasts first, soonest breach first, undated forecasts last among them", () => {
    expect(orderPreventiveFirst(items).map((i) => i.id)).toEqual([
      "p-soon",
      "p-late",
      "p-none",
      "r1",
      "r2",
    ]);
  });

  it("keeps the server's rank among reactive insights", () => {
    const { preventive, reactive } = splitPreventive(items);
    expect(preventive).toHaveLength(3);
    expect(reactive.map((i) => i.id)).toEqual(["r1", "r2"]);
  });

  it("calls a breach within the hour, or already past, imminent", () => {
    expect(breachView(items[4] as Insight, NOW).imminent).toBe(true);
    expect(breachView(items[1] as Insight, NOW).imminent).toBe(false);
    expect(breachView(items[3] as Insight, NOW)).toMatchObject({
      text: "Breach date not forecast",
      imminent: false,
    });
  });
});

describe("exec page models", () => {
  it("maps each verdict to a word and a tone", () => {
    expect(EXEC_VERDICT.on_track).toMatchObject({ label: "On track", tone: "good" });
    expect(EXEC_VERDICT.at_risk.tone).toBe("warn");
    expect(EXEC_VERDICT.off_track.tone).toBe("bad");
    expect(EXEC_VERDICT.unknown.tone).toBe("neutral");
  });

  it("says when the budget runs out before the milestone is due", () => {
    const spend = spendModel(
      {
        usedTokens: 600,
        totalTokens: 1000,
        burnPerDay: 100,
        projectedExhaustionAt: hoursFromNow(48),
        runsOutBeforeDue: true,
      },
      { number: 3, title: "v2", dueOn: hoursFromNow(24 * 10) },
      NOW
    );
    expect(spend.tone).toBe("bad");
    expect(spend.exhaustion.tone).toBe("bad");
    expect(spend.exhaustion.text).toContain("before the milestone is due");
  });

  it("does not claim a projection it does not have", () => {
    const spend = spendModel({ usedTokens: 10, totalTokens: 1000 }, undefined, NOW);
    expect(spend.exhaustion).toMatchObject({ tone: "neutral" });
    expect(spend.exhaustion.text).toContain("Not enough spend history");
    expect(spend.tone).toBe("good");
  });

  it("describes slip in days, early and late", () => {
    const base = {
      verdict: "at_risk",
      headline: "h",
      reasons: [],
      spend: { usedTokens: 0, totalTokens: 0 },
      decisions: [],
      trend: { slipDaysDelta7d: 2 },
    };
    const late = milestoneForecast({
      ...base,
      milestone: { number: 1, title: "v1", slipDays: 6 },
    } as never);
    expect(late?.slip).toEqual({ text: "6 days late", tone: "bad" });
    expect(late?.slipDelta).toBe(2);
    const early = milestoneForecast({
      ...base,
      milestone: { number: 1, title: "v1", slipDays: -1 },
    } as never);
    expect(early?.slip).toEqual({ text: "1 day early", tone: "good" });
    expect(milestoneForecast({ ...base } as never)).toBeUndefined();
  });

  it("shows each decision once, soonest deadline first", () => {
    const option = { label: "Do it", consequence: "cost" };
    const items = collectDecisions(
      [
        { question: "Cut scope?", options: [option] },
        { question: "Move the date?", options: [option], decideBy: hoursFromNow(48) },
      ],
      [
        insight({
          id: "i1",
          type: "release_unlikely",
          decision: { question: "cut scope?", options: [option], decideBy: hoursFromNow(5) },
        }),
      ]
    );
    expect(items.map((d) => d.decision.question)).toEqual(["cut scope?", "Move the date?"]);
    expect(items[0]?.insightId).toBe("i1");
  });

  it("never calls an incomplete read ready, and says how many blockers stand otherwise", () => {
    expect(readinessVerdict({ verdict: "ready", blocking: [] }, true)).toMatchObject({
      label: "Ready to release",
      tone: "good",
    });
    expect(readinessVerdict({ verdict: "ready", blocking: [] }, false)).toMatchObject({
      label: "Unconfirmed",
      tone: "neutral",
    });
    expect(readinessVerdict({ verdict: "unknown", blocking: [] }, true)).toMatchObject({
      label: "Unconfirmed",
    });
    const blocked = readinessVerdict(
      { verdict: "blocked", blocking: [{ kind: "open_issue", ref: "#1", reason: "open" }] },
      true
    );
    expect(blocked).toMatchObject({ label: "Not ready", tone: "bad" });
    expect(blocked.text).toContain("1 blocker stands");
  });

  it("lists the release gates failing first with every blocker counted and the worst one named", () => {
    const rows = execGateRows([
      { gate: "scope", status: "pass", blockers: [], more: 0 },
      {
        gate: "review",
        status: "fail",
        blockers: [{ ref: "#7", reason: "unreviewed", priority: "P0", ageHours: 30 }],
        more: 2,
      },
    ]);
    expect(rows.map((r) => r.gate)).toEqual(["review", "scope"]);
    expect(rows[0]).toMatchObject({ count: 3, tone: "bad" });
    expect(rows[0]?.worst).toMatchObject({ number: 7, reason: "unreviewed", age: "30 h" });
    expect(rows[1]).toMatchObject({ count: 0, worst: undefined });
    expect(execGateRows(undefined)).toEqual([]);
  });

  it("leaves out of the risks list what a decision card already shows", () => {
    const option = { label: "Do it", consequence: "cost" };
    const decided = insight({
      id: "d",
      type: "release_unlikely",
      decision: { question: "Cut?", options: [option] },
    });
    const plain = insight({ id: "p", type: "throughput_drop" });
    expect(undecidedInsights([decided, plain]).map((i) => i.id)).toEqual(["p"]);
  });

  it("leaves missing trend data unknown rather than zero", () => {
    const rows = trendRows({
      series: [
        { day: "2026-12-14", open: 10, closed: 1, throughput: 2 },
        { day: "2026-12-15", open: 8, closed: 3, throughput: 3, cycleP50Hours: 12 },
      ],
      deltas: { open: -2 },
    });
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
    expect(byKey.open).toMatchObject({ delta: -2, goodWhen: "down", latest: "8" });
    expect(byKey.throughput?.delta).toBeUndefined();
    expect(byKey.tokensUsed?.latest).toBeUndefined();
    expect(byKey.cycleP50Hours?.values[0]).toBeNaN();
  });
});

describe("pm page models", () => {
  const ref = (number: number) => ({ number, title: `t${number}`, url: `u${number}` });

  it("lists trouble before good news and drops empty sections", () => {
    const sections = standupSections({
      since: hoursFromNow(-24),
      shipped: [ref(1)],
      newlyBlocked: [ref(2)],
      newRisks: [],
      resolvedRisks: [],
      inReview: [ref(3)],
      decisionsNeeded: [],
    } as never);
    expect(sections.map((s) => s.key)).toEqual(["newlyBlocked", "inReview", "shipped"]);
  });

  it("summarises the standup, and calls an empty one quiet", () => {
    const empty = {
      since: hoursFromNow(-24),
      shipped: [],
      newlyBlocked: [],
      newRisks: [],
      resolvedRisks: [],
      inReview: [],
      decisionsNeeded: [],
    };
    expect(standupSummary(empty as never, NOW)).toMatchObject({
      quiet: true,
      line: "Nothing changed",
    });
    const busy = standupSummary(
      {
        ...empty,
        shipped: [ref(1), ref(2)],
        newlyBlocked: [ref(3)],
        decisionsNeeded: [{}],
      } as never,
      NOW
    );
    expect(busy.line).toBe("1 newly blocked, 2 shipped");
    expect(busy).toMatchObject({ decisions: 1, quiet: false });
  });

  it("orders sprint states by need, oldest item first", () => {
    const item = (number: number, ageHours: number) => ({ number, title: "t", ageHours });
    const groups = sprintGroupViews({
      blocked: [item(1, 2), item(2, 30)],
      unclaimed: [],
      inReview: [],
      idle: [],
      inProgress: [item(3, 1)],
    });
    expect(groups.map((g) => g.key)).toEqual([
      "blocked",
      "unclaimed",
      "idle",
      "inReview",
      "inProgress",
    ]);
    expect(groups[0]?.items.map((i) => i.number)).toEqual([2, 1]);
    expect(groups[0]?.items[0]?.age).toBe("30 h");
  });

  it("puts the cause that holds up the most work first", () => {
    const views = blockedCauseViews([
      { cause: "review", root: "PR #9", blocked: [ref(1)] },
      { cause: "dependency", root: "#4", owner: "a1", blocked: [ref(2), ref(3), ref(4)] },
    ]);
    expect(views.map((v) => v.root)).toEqual(["#4", "PR #9"]);
    expect(views[0]?.cause).toBe("Waiting on another task");
  });

  it("ranks backlog problems by size and shares the whole backlog", () => {
    const rows = backlogRows({
      total: 20,
      counts: { unprioritized: 2, unestimated: 12, stale: 0, orphaned: 5 },
      top: { unprioritized: [], unestimated: [], stale: [], orphaned: [] },
    });
    expect(rows.map((r) => r.key)).toEqual(["unestimated", "orphaned", "unprioritized", "stale"]);
    expect(rows[0]).toMatchObject({ percent: 60, tone: "bad" });
    expect(rows[1]).toMatchObject({ percent: 25, tone: "warn" });
    expect(rows[3]).toMatchObject({ percent: 0, tone: "good" });
  });

  it("lists PRD stages earliest first, including empty ones", () => {
    const stages = prdStages({
      prds: [
        { number: 1, title: "A", stage: "done", tasks: { total: 2, open: 0, closed: 2 } },
        { number: 2, title: "B", stage: "drafted", tasks: { total: 0, open: 0, closed: 0 } },
      ],
    });
    expect(stages.map((s) => s.stage)).toEqual([
      "drafted",
      "tasks_generated",
      "materialized",
      "in_progress",
      "done",
    ]);
    expect(stages[0]?.prds[0]).toMatchObject({ tasks: "No tasks", percent: 0 });
    expect(stages[4]?.prds[0]).toMatchObject({ tasks: "2 of 2 closed", percent: 100 });
  });

  it("shows failing gates first and links blockers that name an issue", () => {
    const gates = gateModels([
      { gate: "scope", status: "pass", blockers: [], more: 0 },
      {
        gate: "ci",
        status: "fail",
        blockers: [
          { ref: "acme/app#12", reason: "red", ageHours: 5 },
          { ref: "main", reason: "x" },
        ],
        more: 2,
      },
      { gate: "review", status: "unknown", blockers: [], more: 0 },
    ]);
    expect(gates.map((g) => [g.gate, g.status])).toEqual([
      ["ci", "Failing"],
      ["review", "Unknown"],
      ["scope", "Passing"],
    ]);
    expect(gates[0]?.blockers[0]).toMatchObject({ number: 12, age: "5 h" });
    expect(gates[0]?.blockers[1]?.number).toBeUndefined();
    expect(gates[0]?.more).toBe(2);
    expect(issueNumberOf("#7")).toBe(7);
  });
});

describe("em page models", () => {
  const fleet = { exhausted: 0, stale: 0, blocked: 0, working: 3, idle: 1, offline: 0 };

  it("is healthy only when nothing is stuck, forecast or slow", () => {
    expect(teamHealth({ fleet, capacityGaps: 0, preventive: 0 }).verdict).toBe("healthy");
  });

  it("needs action when an agent cannot work, and says which", () => {
    const health = teamHealth({
      fleet: { ...fleet, exhausted: 1, stale: 1 },
      capacityGaps: 0,
      preventive: 0,
    });
    expect(health.verdict).toBe("act");
    expect(health.reasons[0]).toContain("2 agents cannot work");
    expect(health.reasons[0]).toContain("out of budget");
    expect(TEAM_VERDICT[health.verdict].tone).toBe("bad");
  });

  it("watches on a gap, a forecast, rework or a slow stage, and never calls an unreadable fleet healthy", () => {
    expect(teamHealth({ fleet, capacityGaps: 1, preventive: 0 }).verdict).toBe("watch");
    expect(teamHealth({ fleet, capacityGaps: 0, preventive: 2 }).verdict).toBe("watch");
    expect(teamHealth({ fleet, capacityGaps: 0, preventive: 0, reworkRate: 0.4 }).verdict).toBe(
      "watch"
    );
    expect(
      teamHealth({
        fleet,
        capacityGaps: 0,
        preventive: 0,
        worstStage: { status: "in_review", p85Hours: 60 },
      }).verdict
    ).toBe("watch");
    expect(teamHealth({ capacityGaps: 0, preventive: 0 }).verdict).toBe("watch");
  });

  it("judges capacity by which side is short", () => {
    const supply = (n: number) => [
      { role: "worker", idleAgents: n, agentIds: [], capabilities: [] },
    ];
    const demand = (n: number) => [
      { priority: "low", readyCount: n, labels: [] },
      { priority: "critical", readyCount: n, labels: [] },
    ];
    expect(
      capacityModel({ demand: demand(2), supply: supply(0), gaps: [], unassignable: [] })
    ).toMatchObject({
      balance: "short",
      tone: "bad",
      ready: 4,
    });
    expect(
      capacityModel({ demand: [], supply: supply(2), gaps: [], unassignable: [] }).balance
    ).toBe("surplus");
    const matched = capacityModel({
      demand: demand(1),
      supply: supply(2),
      gaps: [],
      unassignable: [],
    });
    expect(matched.balance).toBe("balanced");
    expect(matched.demand.map((d) => d.priority)).toEqual(["critical", "low"]);
  });

  it("puts flagged agents first, and spells the flag", () => {
    const card = (agentId: string, over: Partial<AgentScorecard>): AgentScorecard => ({
      agentId,
      name: agentId,
      role: "worker",
      health: "working",
      closed: 5,
      mergedPrs: 5,
      reworkCount: 0,
      tokensUsed: 1000,
      ...over,
    });
    const rows = scorecardRows([
      card("steady", {}),
      card("sloppy", { firstPassRate: 0.4, reworkCount: 4 }),
      card("broke", { health: "exhausted" }),
    ]);
    expect(rows.map((r) => r.agentId)).toEqual(["broke", "sloppy", "steady"]);
    expect(rows[0]?.flags).toEqual(["Out of budget"]);
    expect(rows[1]?.flags).toEqual(["Low first-pass rate", "High rework"]);
    expect(rows[2]?.flags).toEqual([]);
  });

  it("orders stages by the slow tail and names the worst", () => {
    const model = bottleneckModel({
      stages: [
        { status: "in_progress", count: 4, p50Hours: 4, p85Hours: 10 },
        { status: "in_review", count: 3, p50Hours: 20, p85Hours: 40 },
      ],
      worstStage: { status: "in_review", count: 3, p50Hours: 20, p85Hours: 40 },
      reworkRate: 0.3,
    });
    expect(model.stages.map((s) => s.status)).toEqual(["in_review", "in_progress"]);
    expect(model.stages[0]).toMatchObject({ worst: true, percent: 100, p85: "40 h" });
    expect(model.stages[1]?.percent).toBe(25);
    expect(model.rework).toEqual({ percent: 30, tone: "warn" });
  });
});

describe("orchestrator page models", () => {
  it("acts on a stale agent or a claim failing within the hour; watches on work waiting", () => {
    const quiet = { claimsAtRisk: 0, stale: 0, proposals: 0, unclaimedReady: 0 };
    expect(dispatchVerdict(quiet).verdict).toBe("clear");
    expect(dispatchVerdict({ ...quiet, stale: 1 }).verdict).toBe("act");
    expect(dispatchVerdict({ ...quiet, claimsAtRisk: 1, soonestHoursLeft: 0.5 }).verdict).toBe(
      "act"
    );
    expect(dispatchVerdict({ ...quiet, claimsAtRisk: 1, soonestHoursLeft: 6 }).verdict).toBe(
      "watch"
    );
    expect(dispatchVerdict({ ...quiet, unclaimedReady: 3, proposals: 2 }).verdict).toBe("watch");
    expect(dispatchVerdict({ ...quiet, unknownFleet: true }).verdict).toBe("watch");
  });

  it("lists claims at risk soonest first and only the types asked for", () => {
    const rows = forecastRows(
      [
        insight({
          id: "later",
          type: "claim_at_risk",
          forecast: { breachAt: hoursFromNow(5), confidence: "high" },
        }),
        insight({
          id: "other",
          type: "review_sla_forecast",
          forecast: { breachAt: hoursFromNow(1), confidence: "high" },
        }),
        insight({
          id: "sooner",
          type: "agent_stale_soon",
          forecast: { breachAt: hoursFromNow(0.5), confidence: "high" },
        }),
        insight({ id: "reactive", type: "agent_stale" }),
      ],
      NOW,
      ["claim_at_risk", "agent_stale_soon"]
    );
    expect(rows.map((r) => r.id)).toEqual(["sooner", "later"]);
    expect(rows[0]).toMatchObject({ imminent: true });
  });

  it("reads stale agents and their reclaim calls from the swarm brief", () => {
    const call = {
      tool: "agent_manage",
      args: { action: "reclaim_stale" },
      effect: "write",
      reason: "reclaim",
    };
    const stale = staleModel({
      groups: [
        { reason: "stale", count: 2, summary: "2 agents silent", examples: [], next: [call] },
      ],
      attention: {
        items: [
          { agentId: "a1", reason: "stale", detail: "silent 3 h", sinceMinutes: 180 },
          { agentId: "a2", reason: "blocked" },
        ],
      },
    } as never);
    expect(stale?.count).toBe(2);
    expect(stale?.agents).toEqual([{ agentId: "a1", detail: "silent 3 h", since: "3 h" }]);
    expect(stale?.calls[0]?.tool).toBe("agent_manage");
    expect(staleModel({ groups: [], attention: { items: [] } } as never)).toBeUndefined();
  });

  it("proposes the best match first and moves with a target before moves to nowhere", () => {
    const issue = (n: number) => ({ number: n, title: `t${n}`, url: "u" });
    const model = assignmentModel({
      proposals: [
        { agentId: "a", issue: issue(1), score: 1.234, reason: "fits" },
        { agentId: "b", issue: issue(2), score: 3, reason: "best" },
      ],
      rebalance: [
        { fromAgentId: "x", issue: issue(3), reason: "stale" },
        { fromAgentId: "y", toAgentId: "z", issue: issue(4), reason: "overloaded" },
      ],
      nextActions: [],
    });
    expect(model.proposals.map((p) => p.agentId)).toEqual(["b", "a"]);
    expect(model.proposals[1]?.score).toBe("1.23");
    expect(model.rebalance.map((r) => r.issue.number)).toEqual([4, 3]);
    expect(model.unplaced).toBe(1);
  });

  it("reports the critical path in order with its slack", () => {
    const model = criticalPathModel({
      path: [
        { number: 5, title: "a", url: "u" },
        { number: 9, title: "b", url: "u" },
      ],
      totalEstimate: 7.25,
      unit: "days",
      slackDays: -2,
      cycles: [],
      unestimated: [{ number: 9, title: "b", url: "u" }],
    });
    expect(model.steps.map((s) => s.number)).toEqual([5, 9]);
    expect(model.total).toBe("7.3 days");
    expect(model.slack).toEqual({ text: "2 days behind", tone: "bad" });
    expect(model.unestimated).toBe(1);
  });
});

describe("reviewer page models", () => {
  const item = (
    number: number,
    waitMinutes: number,
    over: Partial<ReviewQueueItem> = {}
  ): ReviewQueueItem => ({
    task: { number, title: `task ${number}`, url: "u" },
    submitter: "a",
    submittedAt: hoursFromNow(-1),
    waitMinutes,
    slaMinutes: 600,
    overSla: waitMinutes > 600,
    reworkCount: 0,
    ...over,
  });

  it("bands a wait against the SLA", () => {
    expect(slaBand(item(1, 601))).toBe("over");
    expect(slaBand(item(1, 450))).toBe("nearing");
    expect(slaBand(item(1, 449))).toBe("within");
  });

  it("orders the queue by SLA risk and carries rework and merge blockers per row", () => {
    const blockers = [{ code: "ci_failing", reason: "CI is failing" }];
    const rows = reviewRows([
      item(1, 120),
      item(2, 700, {
        reworkCount: 3,
        pr: { number: 9, url: "p", mergeable: false, blockers: blockers as never },
      }),
      item(3, 480),
    ]);
    expect(rows.map((r) => [r.number, r.band])).toEqual([
      [2, "over"],
      [3, "nearing"],
      [1, "within"],
    ]);
    expect(rows[0]).toMatchObject({
      waiting: "11 h 40 min",
      slaText: "Over the SLA by 1 h 40 min",
      reworkCount: 3,
    });
    expect(rows[0]?.pr?.blockers[0]?.reason).toBe("CI is failing");
    expect(rows[1]?.pr).toBeUndefined();
    expect(rows[2]?.slaText).toBe("8 h left on the SLA");
  });

  it("states the whole queue, not just the loaded part, and names the first review", () => {
    const queue = { total: 40, overSla: 12, slaMinutes: 600 };
    expect(reviewVerdict([], { ...queue, total: 0, overSla: 0 })).toMatchObject({
      label: "Queue empty",
    });
    const verdict = reviewVerdict(reviewRows([item(7, 900), item(8, 100)]), queue);
    expect(verdict).toMatchObject({ label: "Over SLA", tone: "bad" });
    expect(verdict.headline).toContain("12 reviews over the 10 h SLA");
    expect(verdict.first?.number).toBe(7);
    const calm = reviewRows([item(9, 10)]);
    expect(reviewVerdict(calm, { total: 1, overSla: 0, slaMinutes: 600 })).toMatchObject({
      label: "Within SLA",
      tone: "good",
    });
  });
});
