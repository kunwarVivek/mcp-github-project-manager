import { describe, expect, it, vi } from "vitest";
import type { DailyDigest } from "../../../../domain/history";
import { type ProjectSnapshot, ProjectSnapshotSchema } from "../../../../domain/insights/snapshot";
import { describeInsightThresholds } from "../../../../domain/insights/thresholds";
import { DEFAULT_STALE_POLICY } from "../../../../domain/policy";
import { agentScorecardsBrief } from "../../../../services/briefs/agent-scorecards";
import { assignmentPlanBrief } from "../../../../services/briefs/assignment-plan";
import { bottlenecksBrief } from "../../../../services/briefs/bottlenecks";
import { capacityBrief } from "../../../../services/briefs/capacity";
import { cycleTimeChartBrief } from "../../../../services/briefs/charts";
import { criticalPathBrief } from "../../../../services/briefs/critical-path";
import { trendsBrief } from "../../../../services/briefs/trends";
import type { BriefDeps } from "../../../../services/briefs/types";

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

function agent(id: string, over: Partial<Agent> = {}): Agent {
  return {
    id,
    name: id,
    role: "engineer",
    status: "idle",
    lastHeartbeat: ago(60_000),
    registeredAt: ago(30 * DAY),
    ...over,
  } as Agent;
}

function snap(over: Partial<ProjectSnapshot> = {}): ProjectSnapshot {
  return ProjectSnapshotSchema.parse({
    meta: {
      projectId: "PVT_1",
      title: "P",
      repo: { owner: "o", repo: "r" },
      takenAt: NOW.toISOString(),
      graphqlCost: 1,
      pages: 1,
      truncation: { notes: [] },
      totals: { items: 0, pullRequests: 0, milestones: 0 },
    },
    items: [],
    milestones: [],
    iterations: [],
    pullRequests: [],
    agents: [],
    platform: { claimDrift: {} },
    ...over,
  });
}

function depsFor(snapshot: ProjectSnapshot): BriefDeps {
  return {
    snapshots: { take: vi.fn(async () => snapshot) },
    stalePolicy: () => DEFAULT_STALE_POLICY,
    reviewSlaHours: () => 24,
    thresholds: () => describeInsightThresholds(undefined),
    lastStatusUpdate: undefined,
    clock: () => NOW,
    windowDays: 14,
    sprintGoal: undefined,
  };
}

describe("capacityBrief", () => {
  it("states the P0 gap as a decision when nobody is idle", async () => {
    const snapshot = snap({
      items: [
        item(1, { priority: "P0", points: 3 }),
        item(2, { priority: "P0", points: 2 }),
        item(3, { priority: "P0" }),
        item(4, { priority: "P2", labels: ["docs"] }),
        item(5, { state: "open", claimedBy: "a1", claimedAt: ago(HOUR) }),
      ],
      agents: [agent("a1", { status: "working", currentTaskId: "5" })],
    });
    const brief = await capacityBrief(depsFor(snapshot), "PVT_1");

    expect(brief.demand.map((d) => [d.priority, d.readyCount, d.points])).toEqual([
      ["P0", 3, 5],
      ["P2", 1, undefined],
    ]);
    expect(brief.supply).toEqual([]);
    expect(brief.gaps.some((g) => g.startsWith("3 P0 items ready and no idle agent"))).toBe(true);
    expect(brief.unassignable.map((r) => r.number)).toEqual([1, 2, 3, 4]);
  });

  it("groups idle agents by role and does not invent label gaps without capabilities", async () => {
    const snapshot = snap({
      items: [item(1, { priority: "P1", labels: ["ledger"] })],
      agents: [
        agent("a1"),
        agent("r1", { role: "reviewer" }),
        agent("w1", { status: "working", currentTaskId: "9" }),
      ],
    });
    const brief = await capacityBrief(depsFor(snapshot), "PVT_1");

    expect(brief.supply.map((s) => [s.role, s.idleAgents])).toEqual([
      ["engineer", 1],
      ["reviewer", 1],
    ]);
    expect(brief.gaps.join(" ")).not.toContain("ledger");
    expect(brief.unassignable).toEqual([]);
    expect(
      brief.caveats.some((c) => c.includes("capabilities are not in the project snapshot"))
    ).toBe(true);
    expect(brief.nextActions[0]?.args).toMatchObject({ action: "smart_assign", dryRun: true });
  });
});

describe("assignmentPlanBrief", () => {
  it("returns a caveat, not a plan, without an assignment source", async () => {
    const brief = await assignmentPlanBrief(depsFor(snap()), "PVT_1");
    expect(brief.proposals).toEqual([]);
    expect(brief.caveats.some((c) => c.includes("No assignment source"))).toBe(true);
  });

  it("maps the preview to issue refs and offers the same-args apply calls", async () => {
    const snapshot = snap({ items: [item(7, { title: "Seven" })] });
    const preview = vi.fn(async () => ({
      proposals: [
        { agentId: "a1", issueNumber: 7, score: 9, reason: "role match" },
        { agentId: "a1", issueNumber: 8, score: 4, reason: "weaker" },
      ],
      rebalance: [{ fromAgentId: "a2", issueNumber: 3, reason: "stale 2h" }],
    }));
    const brief = await assignmentPlanBrief(
      { ...depsFor(snapshot), assignment: { preview } },
      "PVT_1",
      { agentIds: ["a1"] }
    );

    expect(preview).toHaveBeenCalledWith("PVT_1", { agentIds: ["a1"] });
    expect(brief.proposals).toHaveLength(1);
    expect(brief.proposals[0]?.issue).toMatchObject({ number: 7, title: "Seven" });
    expect(brief.rebalance[0]?.issue.url).toBe("https://github.com/o/r/issues/3");
    expect(brief.nextActions.map((a) => a.args)).toEqual([
      { action: "smart_assign", projectId: "PVT_1", agentIds: ["a1"] },
      { action: "rebalance_workload", projectId: "PVT_1", agentIds: ["a1"] },
    ]);
    expect(brief.nextActions.every((a) => a.effect === "write")).toBe(true);
  });
});

describe("cycleTimeChartBrief per agent", () => {
  it("attributes closed review-loop work as the scorecards do: hand-over comment, else the registry task pointer", async () => {
    const snapshot = snap({
      items: [
        // Closed through review: no claim holder, only the hand-over names the agent.
        item(1, {
          state: "closed",
          closedAt: ago(DAY),
          deliveredBy: "a1",
          startedAt: ago(DAY + 4 * HOUR),
        }),
        // Closed, no hand-over comment, but a1's registry pointer still names it.
        item(2, { state: "closed", closedAt: ago(DAY), startedAt: ago(DAY + 6 * HOUR) }),
        // Another agent's delivery, and work nobody is attributed.
        item(3, {
          state: "closed",
          closedAt: ago(DAY),
          deliveredBy: "a2",
          startedAt: ago(DAY + 9 * HOUR),
        }),
        item(4, { state: "closed", closedAt: ago(DAY), startedAt: ago(DAY + 12 * HOUR) }),
      ],
      agents: [agent("a1", { currentTaskId: "2" }), agent("a2")],
    });
    const deps = depsFor(snapshot);

    const a1 = await cycleTimeChartBrief(deps, "PVT_1", { days: 30, agentId: "a1" });
    const gone = await cycleTimeChartBrief(deps, "PVT_1", { days: 30, agentId: "departed" });
    const team = await cycleTimeChartBrief(deps, "PVT_1", { days: 30 });

    expect(a1).toMatchObject({ agentId: "a1", count: 2, hours: [4, 6] });
    expect(gone).toMatchObject({ agentId: "departed", count: 0, hours: [] });
    expect(team.hours).toEqual([4, 6, 9, 12]);
    expect(team.agentId).toBeUndefined();
  });
});

describe("agentScorecardsBrief", () => {
  it("computes closed, merged PRs, first-pass rate, rework, cost and p50 from the snapshot", async () => {
    const snapshot = snap({
      items: [
        item(1, {
          state: "closed",
          claimedBy: "a1",
          claimedAt: ago(DAY + 24 * HOUR),
          closedAt: ago(DAY),
        }),
        item(2, {
          state: "closed",
          claimedBy: "a1",
          claimedAt: ago(DAY + 10 * HOUR),
          closedAt: ago(DAY),
        }),
        item(3, { claimedBy: "a1", claimedAt: ago(HOUR), rejectionCount: 2 }),
        item(4, {
          state: "closed",
          claimedBy: "a2",
          claimedAt: ago(40 * DAY),
          closedAt: ago(30 * DAY),
        }),
        item(5, { state: "closed", closedAt: ago(DAY) }),
      ],
      pullRequests: [
        {
          number: 11,
          title: "pr",
          url: "u",
          state: "merged",
          isDraft: false,
          createdAt: ago(2 * DAY),
          updatedAt: ago(DAY),
          reviewDecision: "approved",
          ciState: "success",
          linkedIssueNumbers: [1],
        },
        {
          number: 12,
          title: "pr",
          url: "u",
          state: "merged",
          isDraft: false,
          createdAt: ago(2 * DAY),
          updatedAt: ago(DAY),
          reviewDecision: "approved",
          ciState: "success",
          linkedIssueNumbers: [99],
        },
        {
          number: 13,
          title: "pr",
          url: "u",
          state: "open",
          isDraft: false,
          createdAt: ago(DAY),
          updatedAt: ago(DAY),
          reviewDecision: "none",
          ciState: "none",
          linkedIssueNumbers: [2],
        },
      ],
      agents: [
        agent("a1", { budget: { used: 600, total: 1000 } }),
        agent("a2"),
        agent("a3", { status: "offline" }),
      ],
    });
    const brief = await agentScorecardsBrief(depsFor(snapshot), "PVT_1");
    const a1 = brief.agents.find((a) => a.agentId === "a1");

    expect(brief.agents.map((a) => a.agentId)).toEqual(["a1", "a2", "a3"]);
    expect(a1).toMatchObject({
      closed: 2,
      mergedPrs: 1,
      reworkCount: 2,
      tokensUsed: 600,
      costPerMergedPr: 600,
      cycleTimeP50Hours: 10,
      health: "idle",
    });
    expect(a1?.firstPassRate).toBeCloseTo(2 / 3);
    expect(brief.agents.find((a) => a.agentId === "a2")).toMatchObject({ closed: 0, mergedPrs: 0 });
    expect(brief.agents.find((a) => a.agentId === "a2")?.firstPassRate).toBeUndefined();
    expect(brief.agents.find((a) => a.agentId === "a2")?.costPerMergedPr).toBeUndefined();
    expect(brief.agents.find((a) => a.agentId === "a3")?.health).toBe("offline");
    expect(brief.window.days).toBe(14);
    expect(
      brief.caveats.some((c) => c.includes("1 item closed in the window is not attributed"))
    ).toBe(true);
  });

  describe("closed work after the review loop", () => {
    // Submitting clears the board claim and approving clears the agent's current task: a closed
    // item carries neither, only the hand-over comment the snapshot reads into `deliveredBy`.
    type Pr = ProjectSnapshot["pullRequests"][number];
    const mergedPr = (number: number, linked: number): Pr => ({
      number,
      title: "pr",
      url: "u",
      state: "merged",
      isDraft: false,
      createdAt: ago(2 * DAY),
      updatedAt: ago(DAY),
      reviewDecision: "approved",
      ciState: "success",
      linkedIssueNumbers: [linked],
    });

    it("attributes it to the agent its hand-over names, and shows nothing for an agent that delivered none", async () => {
      const snapshot = snap({
        items: [
          item(1, { state: "closed", closedAt: ago(DAY), deliveredBy: "a1" }),
          item(2, {
            state: "closed",
            closedAt: ago(2 * DAY),
            deliveredBy: "a1",
            rejectionCount: 1,
          }),
          item(3, { state: "closed", closedAt: ago(DAY), deliveredBy: "a2" }),
          item(4, { state: "closed", closedAt: ago(40 * DAY), deliveredBy: "a2" }),
        ],
        pullRequests: [mergedPr(21, 1), mergedPr(22, 3)],
        agents: [agent("a1"), agent("a2"), agent("idle")],
      });
      const brief = await agentScorecardsBrief(depsFor(snapshot), "PVT_1");
      const card = (id: string) => brief.agents.find((a) => a.agentId === id);

      expect(card("a1")).toMatchObject({
        closed: 2,
        mergedPrs: 1,
        reworkCount: 1,
        meanCyclesToApprove: 1.5,
      });
      expect(card("a1")?.firstPassRate).toBeCloseTo(1 / 2);
      expect(card("a2")).toMatchObject({ closed: 1, mergedPrs: 1 });
      expect(card("idle")).toMatchObject({ closed: 0, mergedPrs: 0 });
      expect(card("idle")?.firstPassRate).toBeUndefined();
      expect(card("idle")?.costPerMergedPr).toBeUndefined();
      expect(brief.caveats.some((c) => c.includes("not attributed"))).toBe(false);
      // The claim time is cleared with the claim, so cycle time cannot be measured; the brief says so.
      expect(card("a1")?.cycleTimeP50Hours).toBeUndefined();
      expect(brief.caveats).toContainEqual(
        expect.stringMatching(/^3 closed items have no usable claim time/)
      );
    });

    it("measures cycle time of work closed through review from its first start", async () => {
      const snapshot = snap({
        items: [
          // Closed through review: claimed-at is cleared, started-at is not.
          item(1, {
            state: "closed",
            closedAt: ago(DAY),
            deliveredBy: "a1",
            startedAt: ago(DAY + 3 * HOUR),
          }),
          item(2, {
            state: "closed",
            closedAt: ago(DAY),
            deliveredBy: "a1",
            startedAt: ago(DAY + 5 * HOUR),
          }),
          // Closed before started-at existed: no sample, and the caveat names it.
          item(3, { state: "closed", closedAt: ago(DAY), deliveredBy: "a1" }),
        ],
        agents: [agent("a1")],
      });
      const brief = await agentScorecardsBrief(depsFor(snapshot), "PVT_1");

      expect(brief.agents.find((a) => a.agentId === "a1")?.cycleTimeP50Hours).toBe(3);
      expect(brief.caveats).toContainEqual(
        expect.stringMatching(/^1 closed item has no usable claim time/)
      );
    });

    it("counts a delivery once while the registry still points the agent at the closed item", async () => {
      const snapshot = snap({
        items: [item(1, { state: "closed", closedAt: ago(DAY), deliveredBy: "a1" })],
        agents: [agent("a1", { status: "needs_review", currentTaskId: "1" })],
      });
      const [card] = (await agentScorecardsBrief(depsFor(snapshot), "PVT_1")).agents;

      expect(card?.closed).toBe(1);
    });

    it("leaves an item that still carries a claim with its holder", async () => {
      const snapshot = snap({
        items: [
          item(1, { state: "closed", closedAt: ago(DAY), claimedBy: "a2", deliveredBy: "a1" }),
        ],
        agents: [agent("a1"), agent("a2")],
      });
      const brief = await agentScorecardsBrief(depsFor(snapshot), "PVT_1");

      expect(brief.agents.map((a) => [a.agentId, a.closed])).toEqual([
        ["a2", 1],
        ["a1", 0],
      ]);
    });

    it("names the closed work it cannot attribute and the work of agents that are gone", async () => {
      const snapshot = snap({
        items: [
          item(1, { state: "closed", closedAt: ago(DAY) }),
          item(2, { state: "closed", closedAt: ago(DAY), deliveredBy: "gone-1" }),
          item(3, { state: "closed", closedAt: ago(DAY), deliveredBy: "gone-1" }),
          // Closed while its submitter's registry entry still names it: attributed, not a gap.
          item(4, { state: "closed", closedAt: ago(DAY) }),
        ],
        agents: [agent("a1", { status: "needs_review", currentTaskId: "4" })],
      });
      const brief = await agentScorecardsBrief(depsFor(snapshot), "PVT_1");

      expect(brief.agents[0]?.closed).toBe(1);
      expect(brief.caveats).toContain(
        "1 item closed in the window is not attributed to any agent: no claim, and no hand-over comment among its 10 newest comments names one."
      );
      expect(brief.caveats).toContain(
        "2 items closed in the window were delivered by an agent no longer registered (gone-1), so no scorecard counts them."
      );
    });

    it("does not call a delivering agent gone when the registry could not be read", async () => {
      const snapshot = snap({
        items: [item(1, { state: "closed", closedAt: ago(DAY), deliveredBy: "a1" })],
        platform: {
          claimDrift: { registryClaims: [], boardClaims: [] },
          registryError: "registry branch missing",
        },
      });
      const brief = await agentScorecardsBrief(depsFor(snapshot), "PVT_1");

      expect(brief.caveats).toContain("Agent registry unreadable: registry branch missing");
      expect(brief.caveats.some((c) => c.includes("no longer registered"))).toBe(false);
    });
  });

  it("counts rework of submitted work exactly and attributes it through the registry's current task", async () => {
    const snapshot = snap({
      items: [
        item(1, {
          state: "closed",
          claimedBy: "a1",
          claimedAt: ago(3 * DAY),
          closedAt: ago(DAY),
          rejectionCount: 1,
        }),
        // Handed over for review: the claim is cleared, the registry still names the submitter.
        item(2, {
          agentStatus: "review",
          reviewState: "awaiting_review",
          status: "In Review",
          rejectionCount: 15,
        }),
      ],
      agents: [agent("a1", { status: "needs_review", currentTaskId: "2" })],
    });
    const [card] = (await agentScorecardsBrief(depsFor(snapshot), "PVT_1")).agents;

    // 16 rejections; submissions = 16 rejections + the closed one + the awaiting one = 18.
    expect(card).toMatchObject({ reworkCount: 16, approximate: false });
    expect(card?.reworkRate).toBeCloseTo(16 / 18);
    expect(card?.meanCyclesToApprove).toBe(2);
  });

  it("marks a row approximate while a reviewed item's thread is only partly counted", async () => {
    const snapshot = snap({
      items: [
        item(2, {
          agentStatus: "review",
          reviewState: "awaiting_review",
          status: "In Review",
          rejectionCount: 10,
          rejectionsPartial: true,
        }),
      ],
      agents: [agent("a1", { status: "needs_review", currentTaskId: "2" })],
    });
    const [card] = (await agentScorecardsBrief(depsFor(snapshot), "PVT_1")).agents;
    expect(card?.approximate).toBe(true);
  });

  it("measures tokens from the first history day when it is recorded", async () => {
    const snapshot = snap({ agents: [agent("a1", { budget: { used: 600, total: 1000 } })] });
    const digest = {
      day: "2026-11-30",
      budgets: [{ ownerId: "a1", usedTokens: 250, totalTokens: 1000 }],
    } as DailyDigest;
    const brief = await agentScorecardsBrief(
      { ...depsFor(snapshot), history: { series: async () => [digest] } },
      "PVT_1"
    );
    expect(brief.agents[0]?.tokensUsed).toBe(350);
    expect(brief.caveats.some((c) => c.includes("since 2026-11-30"))).toBe(true);
  });
});

function digest(day: string, over: Partial<DailyDigest> & { used?: number }): DailyDigest {
  const { used, ...rest } = over;
  return {
    projectId: "PVT_1",
    day,
    generatedAt: `${day}T10:00:00Z`,
    truncated: false,
    counts: { open: 0, closed: 0, inProgress: 0, inReview: 0, blocked: 0, ready: 0 },
    closedToday: 0,
    mergedPrsToday: 0,
    milestones: [],
    budgets: used === undefined ? [] : [{ ownerId: "a", usedTokens: used, totalTokens: 1000 }],
    insights: [],
    ...rest,
  } as DailyDigest;
}

describe("trendsBrief", () => {
  it("builds the series, per-day spend and deltas", async () => {
    const series = [
      digest("2026-12-05", {
        counts: { open: 10, closed: 0, inProgress: 0, inReview: 0, blocked: 0, ready: 0 },
        closedToday: 0,
        used: 100,
      }),
      digest("2026-12-06", {
        counts: { open: 8, closed: 3, inProgress: 0, inReview: 0, blocked: 0, ready: 0 },
        closedToday: 3,
        used: 250,
      }),
      digest("2026-12-07", {
        counts: { open: 7, closed: 8, inProgress: 0, inReview: 0, blocked: 0, ready: 0 },
        closedToday: 5,
        used: 400,
      }),
    ];
    const brief = await trendsBrief(
      { ...depsFor(snap()), history: { series: async () => series } },
      "PVT_1",
      { periodDays: 3 }
    );

    expect(brief.series.map((p) => [p.day, p.open, p.throughput, p.tokensUsed])).toEqual([
      ["2026-12-05", 10, 0, undefined],
      ["2026-12-06", 8, 3, 150],
      ["2026-12-07", 7, 5, 150],
    ]);
    expect(brief.deltas.open).toBe(-3);
    expect(brief.deltas.throughput).toBe(4);
    expect(brief.caveats.some((c) => c.includes("History starts"))).toBe(false);
  });

  it("trends without periodDays uses 7", async () => {
    const series = vi.fn(async () => [digest("2026-12-07", {})]);
    const brief = await trendsBrief({ ...depsFor(snap()), history: { series } }, "PVT_1");
    expect(brief.periodDays).toBe(7);
    expect(series).toHaveBeenCalledWith("PVT_1", 7);
  });

  it("says when history starts instead of inventing a trend", async () => {
    const brief = await trendsBrief(
      { ...depsFor(snap()), history: { series: async () => [digest("2026-12-07", {})] } },
      "PVT_1"
    );
    expect(brief.deltas).toEqual({});
    expect(brief.caveats).toContain(
      "History starts 2026-12-07; a trend needs at least 2 recorded days."
    );
  });

  it("returns a caveat without a history source", async () => {
    const brief = await trendsBrief(depsFor(snap()), "PVT_1");
    expect(brief.series).toEqual([]);
    expect(brief.caveats.some((c) => c.includes("No daily history"))).toBe(true);
  });
});

describe("criticalPathBrief", () => {
  const blocker = (number: number) => ({ number, state: "open" as const });

  it("finds the longest weighted chain and its slack against the milestone", async () => {
    const snapshot = snap({
      milestones: [
        {
          number: 1,
          title: "M1",
          dueOn: fromNow(20 * DAY),
          state: "open",
          openIssues: 4,
          closedIssues: 2,
        },
      ],
      items: [
        item(1, { estimate: 2 }),
        item(2, { estimate: 3, blockedBy: [blocker(1)] }),
        item(3, { estimate: 1, blockedBy: [blocker(2)], milestoneNumber: 1 }),
        item(4, { estimate: 4 }),
        item(8, { state: "closed", estimate: 3, closedAt: ago(2 * DAY) }),
        item(9, { state: "closed", estimate: 4, closedAt: ago(3 * DAY) }),
      ],
    });
    const brief = await criticalPathBrief(depsFor(snapshot), "PVT_1");

    expect(brief.path.map((p) => p.number)).toEqual([1, 2, 3]);
    expect(brief.totalEstimate).toBe(6);
    expect(brief.unit).toBe("points");
    // 7 points in 14 days = 0.5/day; 6 points take 12 days; due in 20 days.
    expect(brief.slackDays).toBe(8);
  });

  it("reports cycles and leaves slack out when no velocity is measured", async () => {
    const snapshot = snap({
      items: [item(1, { blockedBy: [blocker(2)] }), item(2, { blockedBy: [blocker(1)] }), item(3)],
    });
    const brief = await criticalPathBrief(depsFor(snapshot), "PVT_1");

    expect(brief.cycles.map((c) => c.map((r) => r.number))).toEqual([[1, 2]]);
    expect(brief.path.map((p) => p.number)).toEqual([3]);
    expect(brief.unit).toBe("items");
    expect(brief.slackDays).toBeUndefined();
    expect(brief.caveats.some((c) => /dependency cycle/.test(c))).toBe(true);
  });

  it("weighs the chain by points, not by how many links it has", async () => {
    const snapshot = snap({
      items: [
        // 1 -> 2 -> 3 is the longest chain but weighs 3 points; 4 -> 5 weighs 9.
        item(1, { points: 1 }),
        item(2, { points: 1, blockedBy: [blocker(1)] }),
        item(3, { points: 1, blockedBy: [blocker(2)] }),
        item(4, { points: 8 }),
        item(5, { points: 1, blockedBy: [blocker(4)] }),
      ],
    });
    const brief = await criticalPathBrief(depsFor(snapshot), "PVT_1");

    expect(brief.path.map((p) => p.number)).toEqual([4, 5]);
    expect(brief.totalEstimate).toBe(9);
    expect(brief.unit).toBe("points");
  });
});

describe("bottlenecksBrief", () => {
  it("names the worst stage by p85 and the rework rate", async () => {
    const snapshot = snap({
      items: [
        item(1, {
          state: "closed",
          createdAt: ago(10 * DAY),
          claimedBy: "a",
          claimedAt: ago(5 * DAY),
          closedAt: ago(DAY),
        }),
        item(2, {
          state: "closed",
          createdAt: ago(6 * DAY),
          claimedBy: "a",
          claimedAt: ago(5 * DAY),
          closedAt: ago(2 * DAY),
        }),
        item(3, {
          claimedAt: ago(7 * DAY),
          agentStatus: "review",
          reviewState: "awaiting_review",
          status: "In Review",
          statusEnteredAt: ago(150 * HOUR),
          rejectionCount: 1,
        }),
        item(4, { createdAt: ago(10 * HOUR) }),
        item(5, { state: "closed", closedAt: ago(DAY) }),
      ],
    });
    const brief = await bottlenecksBrief(depsFor(snapshot), "PVT_1");
    const stage = (name: string) => brief.stages.find((s) => s.status === name);

    expect(stage("in_progress")).toMatchObject({ count: 2, p50Hours: 72, p85Hours: 96 });
    expect(stage("backlog")).toMatchObject({ count: 3, p85Hours: 120 });
    expect(stage("review")).toMatchObject({ count: 1, p85Hours: 150 });
    expect(brief.worstStage?.status).toBe("review");
    // Reached review: items 1, 2, 3 and 5 (closed); one of them was rejected.
    expect(brief.reworkRate).toBeCloseTo(1 / 4);
    expect(brief.caveats.some((c) => c.includes("1 item has no usable stage timestamps"))).toBe(
      true
    );
  });

  it("times in-progress and blocked work from the status stamp, not the claim or last update", async () => {
    const snapshot = snap({
      items: [
        item(1, {
          claimedBy: "a",
          claimedAt: ago(10 * DAY),
          statusEnteredAt: ago(2 * DAY),
          updatedAt: ago(HOUR),
          agentStatus: "in_progress",
        }),
        item(2, {
          agentStatus: "blocked",
          statusEnteredAt: ago(30 * HOUR),
          updatedAt: ago(HOUR),
        }),
      ],
    });
    const brief = await bottlenecksBrief(depsFor(snapshot), "PVT_1");
    const stage = (name: string) => brief.stages.find((s) => s.status === name);

    expect(stage("in_progress")).toMatchObject({ count: 1, p50Hours: 48 });
    expect(stage("blocked")).toMatchObject({ count: 1, p50Hours: 30 });
  });

  it("is honest on an empty project", async () => {
    const brief = await bottlenecksBrief(depsFor(snap()), "PVT_1");
    expect(brief.stages).toEqual([]);
    expect(brief.worstStage).toBeUndefined();
    expect(brief.reworkRate).toBeUndefined();
    expect(brief.caveats).toContain("No stage durations could be measured.");
  });
});
