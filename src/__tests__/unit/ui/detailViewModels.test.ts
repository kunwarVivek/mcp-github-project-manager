import { describe, expect, it } from "vitest";
import {
  agentActivity,
  agentBudget,
  agentVerdict,
  reviewWait,
  scorecardFacts,
} from "../../../../ui/src/lib/agentDetail";
import { gateModels, milestoneForecast, scopeChange } from "../../../../ui/src/lib/milestoneDetail";
import {
  auditModel,
  authModel,
  policyModel,
  projectRows,
  setupModel,
} from "../../../../ui/src/lib/opsView";
import {
  aboutAgent,
  aboutMilestone,
  aboutTask,
  activeAck,
  activeSnooze,
  groupByHorizon,
  subjectLink,
} from "../../../../ui/src/lib/related";
import { checkState, taskModel } from "../../../../ui/src/lib/taskDetail";
import type { DashboardAgentDetail, DashboardTask } from "../../../domain/dashboard/api";
import { DEFAULT_INSIGHT_THRESHOLDS } from "../../../domain/insights/thresholds";
import type { Insight } from "../../../domain/insights/types";

const NOW = new Date("2026-03-10T12:00:00Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

function insight(over: Partial<Insight> = {}): Insight {
  return {
    id: "i1",
    family: "flow_blockers",
    type: "blocked_chain",
    severity: "high",
    score: 70,
    headline: "Three issues are blocked behind #212",
    evidence: [],
    subject: { kind: "issue", ref: "#212", title: "OAuth callback" },
    relatedSubjects: [],
    roles: ["pm", "em"],
    next: [{ tool: "manage_issues", args: {}, effect: "read", reason: "Read it" }],
    firstSeenAt: ago(90),
    ...over,
  };
}

function agent(over: Partial<DashboardAgentDetail> = {}): DashboardAgentDetail {
  return {
    agent: {
      id: "a1",
      name: "Builder",
      role: "engineer",
      runtime: "codex",
      status: "working",
      capabilities: [],
    },
    task: { taskId: "9", issueNumber: 9, title: "Meter" },
    budget: null,
    heartbeat: { lastHeartbeat: ago(2), ageMinutes: 2, staleAfterMinutes: 30, isStale: false },
    caveats: [],
    ...over,
  };
}

describe("agent verdict", () => {
  it("ranks a spent budget above silence, and silence above blocked", () => {
    const stale = agent({ heartbeat: { ageMinutes: 190, staleAfterMinutes: 30, isStale: true } });
    expect(agentVerdict(stale)).toMatchObject({ state: "stale" });
    expect(agentVerdict(stale).reason).toBe("Silent for 3 h 10 min; the limit is 30 min.");
    const spent = {
      ...stale,
      budget: { isExhausted: true, totalTokens: 20000 },
    } as unknown as DashboardAgentDetail;
    expect(agentVerdict(spent).state).toBe("exhausted");
    expect(agentVerdict(agent({ agent: { ...agent().agent, status: "blocked" } })).state).toBe(
      "blocked"
    );
  });

  it("prefers the server's scorecard classification", () => {
    const detail = agent({
      scorecard: {
        agentId: "a1",
        name: "Builder",
        role: "engineer",
        health: "idle",
        closed: 0,
        mergedPrs: 0,
        reworkCount: 0,
        tokensUsed: 0,
      },
    });
    expect(agentVerdict(detail).state).toBe("idle");
  });
});

describe("review wait", () => {
  it("states the wait against the SLA and flags a breach", () => {
    expect(reviewWait(undefined)).toBeUndefined();
    const over = reviewWait({ waitingMinutes: 1860, slaMinutes: 1440, overSla: true });
    expect(over).toMatchObject({ overSla: true, tone: "bad", percent: 100 });
    expect(over?.label).toContain("Waiting 31 h against a 24 h review SLA");
    expect(reviewWait({ waitingMinutes: 120, slaMinutes: 1440, overSla: false })?.tone).toBe(
      "good"
    );
  });
});

describe("agent budget", () => {
  const budget = {
    agentId: "a1",
    agentName: "B",
    totalTokens: 20000,
    meteredTokens: 16000,
    reportedTokens: 400,
    usedTokens: 16400,
    remainingTokens: 3600,
    usagePercent: 82,
    isWarning: true,
    isExhausted: false,
  };
  it("projects exhaustion from the fleet owner and is honest when it cannot", () => {
    const projected = agentBudget(
      budget,
      {
        agentId: "a1",
        totalTokens: 20000,
        usedTokens: 16400,
        usagePercent: 82,
        state: "warning",
        projectedExhaustionAt: new Date(NOW.getTime() + 3 * 3_600_000).toISOString(),
      },
      NOW
    );
    expect(projected).toMatchObject({ tone: "warn", projectionTone: "warn" });
    expect(projected?.projection).toContain("runs out in 3 h");
    expect(projected?.provenance).toContain("self-reported");
    expect(agentBudget(budget, undefined, NOW)?.projection).toMatch(/^No projection yet/);
    expect(agentBudget(null, undefined, NOW)).toBeUndefined();
  });
});

describe("scorecard and activity", () => {
  it("leaves out measures the window cannot support instead of zeroing them", () => {
    const facts = scorecardFacts({
      agentId: "a",
      name: "A",
      role: "r",
      health: "working",
      closed: 4,
      mergedPrs: 0,
      reworkCount: 1,
      tokensUsed: 1200,
    });
    expect(facts.map((f) => f.label)).toEqual(["Closed", "Merged PRs", "Rework", "Tokens used"]);
    expect(scorecardFacts(undefined)).toEqual([]);
  });

  it("orders the event feed with state-only facts newest first", () => {
    const entries = agentActivity(
      agent({ reworkFeedback: { body: "Tests missing", rejectedAt: ago(30) } }),
      [
        { id: "e1", time: ago(2), kind: "agent.heartbeat", progress: 60, target: "acme/app#9" },
        {
          id: "e2",
          time: ago(60),
          kind: "mutation.completed",
          tool: "agent_work",
          action: "submit_work_product",
          target: "acme/app#9",
        },
      ]
    );
    expect(entries.map((e) => e.id)).toEqual(["feed:e1", "rework", "feed:e2"]);
    expect(entries[0]).toMatchObject({
      title: "Heartbeat",
      detail: "Reported 60% progress on acme/app#9",
    });
    expect(entries[2]?.title).toBe("Ran agent_work.submit_work_product");
    expect(entries[1]).toMatchObject({ tone: "bad", detail: "Tests missing" });
  });

  it("falls back to the state's heartbeat when the feed has none", () => {
    const entries = agentActivity(agent(), []);
    expect(entries.map((e) => e.id)).toEqual(["heartbeat"]);
  });
});

describe("task model", () => {
  const detail = (
    over: Partial<DashboardTask["task"]> = {},
    claim: DashboardTask["claim"] = null
  ): DashboardTask => ({
    task: {
      number: 9,
      title: "T",
      url: "u",
      status: "active" as never,
      labels: [],
      assignees: [],
      blockedBy: [],
      blocking: [],
      updatedAt: ago(120),
      ...over,
    },
    claim,
    workProducts: [],
    reviews: [],
    caveats: [],
  });
  it("puts blockers ahead of ownership in the verdict", () => {
    expect(
      taskModel(detail({ blockedBy: [3, 4] }, { agentId: "a", name: "A", status: "working" }), NOW)
        .verdict
    ).toMatchObject({ label: "Blocked", tone: "bad" });
    expect(taskModel(detail(), NOW).verdict.label).toBe("Unclaimed");
    expect(
      taskModel(detail({}, { agentId: "a", name: "A", status: "working" }), NOW).owner
    ).toMatchObject({ kind: "agent", agentId: "a" });
  });
  it("states time in status, and says when the board never stamped it", () => {
    const stamped = { ...detail(), statusEnteredAt: ago(2880) };
    expect(taskModel(stamped, NOW).statusAge).toBe("Active since 2 d ago.");
    expect(taskModel(detail(), NOW).statusAge).toContain("unknown");
  });
  it("lists rejections with feedback among submissions, newest first", () => {
    const withReview: DashboardTask = {
      ...detail(),
      reviews: [{ verdict: "rejected", reviewer: "Rev 1", feedback: "Add tests", at: ago(30) }],
      workProducts: [
        {
          id: "w1",
          agentId: "a",
          taskId: "9",
          commitShas: [],
          filesChanged: [],
          summary: "First",
          submittedAt: ago(90),
        },
      ],
    };
    const history = taskModel(withReview, NOW).history;
    expect(history.map((h) => h.title)).toEqual(["Rejected by Rev 1", "Submitted work"]);
    expect(history[0]).toMatchObject({ tone: "bad", detail: "Add tests" });
  });
  it("never reads missing test results as passing", () => {
    expect(checkState(undefined).tone).toBe("neutral");
    expect(checkState({ passed: 5, failed: 1, skipped: 0, total: 6 })).toMatchObject({
      label: "Tests failing",
      tone: "bad",
    });
    expect(checkState({ passed: 0, failed: 0, skipped: 0, total: 0 }).tone).toBe("warn");
  });
});

describe("insight relations", () => {
  const all = [
    insight({
      id: "a",
      subject: { kind: "agent", ref: "a1" },
      type: "agent_stale",
      family: "agent_health",
    }),
    insight({ id: "b", subject: { kind: "issue", ref: "acme/app#9" } }),
    insight({
      id: "c",
      agentIds: ["a1"],
      subject: { kind: "repo", ref: "acme/app" },
      type: "agent_stale_soon",
      family: "agent_health",
    }),
    insight({
      id: "d",
      subject: { kind: "milestone", ref: "v2", title: "Release", url: "https://x/milestone/4" },
      relatedSubjects: [{ kind: "issue", ref: "#212" }],
      type: "milestone_at_risk",
      family: "delivery_risk",
    }),
    insight({ id: "pr", subject: { kind: "pr", ref: "#9" } }),
  ];
  it("matches by agent id, issue number (not PR number) and milestone", () => {
    expect(aboutAgent(all, "a1").map((i) => i.id)).toEqual(["a", "c"]);
    expect(aboutTask(all, 9).map((i) => i.id)).toEqual(["b"]);
    expect(aboutTask(all, 212).map((i) => i.id)).toContain("d");
    expect(aboutMilestone(all, { number: 4, title: "Other" }).map((i) => i.id)).toEqual(["d"]);
  });
  it("puts forecasts before what is already wrong", () => {
    const [ahead, now] = groupByHorizon(all);
    expect(ahead?.items.map((i) => i.id)).toEqual(["c"]);
    expect(now?.items.length).toBe(4);
  });
  it("links to this dashboard where a page exists and to GitHub otherwise", () => {
    expect(subjectLink({ kind: "issue", ref: "owner/repo#12" })).toEqual({
      href: "#/tasks/12",
      external: false,
    });
    expect(subjectLink({ kind: "milestone", ref: "v2", url: "https://x/milestone/4" })).toEqual({
      href: "#/milestones/4",
      external: false,
    });
    expect(subjectLink({ kind: "pr", ref: "#3", url: "https://x/pull/3" })).toEqual({
      href: "https://x/pull/3",
      external: true,
    });
    expect(subjectLink({ kind: "repo", ref: "a/b" })).toBeUndefined();
  });
  it("ignores an expired ack, an elapsed snooze and another role's ack", () => {
    const ack = {
      insightId: "i1",
      by: "maria",
      at: ago(500),
      expiresAt: ago(10),
      scoreAtAck: 50,
      role: "pm" as const,
    };
    expect(activeAck(insight({ ack }), "pm", NOW)).toBeUndefined();
    expect(activeAck(insight({ ack: { ...ack, expiresAt: undefined } }), "pm", NOW)?.by).toBe(
      "maria"
    );
    expect(
      activeAck(insight({ ack: { ...ack, expiresAt: undefined } }), "em", NOW)
    ).toBeUndefined();
    const snooze = { insightId: "i1", by: "maria", at: ago(500), until: ago(1), scoreAtSnooze: 50 };
    expect(activeSnooze(insight({ snooze }), "pm", NOW)).toBeUndefined();
  });
});

describe("milestone detail", () => {
  it("says late and by how much from the forecast, and degrades without one", () => {
    const metrics = {
      id: "4",
      title: "v2",
      dueDate: "2026-03-18T00:00:00Z",
      openIssues: 14,
      closedIssues: 22,
      totalIssues: 36,
      completionPercentage: 61,
      status: "active" as never,
      isOverdue: false,
      isAtRisk: true,
    };
    const withHealth = milestoneForecast(
      {
        metrics,
        caveats: [],
        health: {
          milestone: { number: 4, title: "v2" },
          verdict: "off_track",
          rationale: "late",
          progress: { open: 14, closed: 22, percent: 61 },
          projectedFinish: "2026-03-24T00:00:00Z",
          slipDays: 6,
          throughputPerDay: 1.4,
          throughputLowerBound: true,
        },
      },
      NOW
    );
    expect(withHealth).toMatchObject({
      verdict: "off_track",
      projected: "Projected Mar 24, 2026, 6 days late",
    });
    expect(withHealth.pace).toContain("lower bound");
    expect(milestoneForecast({ metrics, caveats: [] }, NOW)).toMatchObject({ verdict: "at_risk" });
  });

  it("lists failing gates first and folds a flat blocker list into gates", () => {
    const gates = gateModels({
      blocking: [
        { kind: "failing_ci", ref: "#7", reason: "red" },
        { kind: "open_issue", ref: "#8", reason: "open" },
      ],
    });
    expect(gates.map((g) => [g.gate, g.status])).toEqual([
      ["ci", "fail"],
      ["scope", "fail"],
      ["review", "pass"],
      ["notes", "pass"],
    ]);
  });

  it("reports scope growth, shrinkage and missing history honestly", () => {
    expect(scopeChange(undefined)).toBeUndefined();
    expect(scopeChange({ sinceDay: "2026-03-01", was: 30, now: 36, added: 8 })).toMatchObject({
      label: "Grew by 6 items",
      growing: true,
    });
    expect(scopeChange({ sinceDay: "2026-03-01", was: 30, now: 29, added: 0 })?.label).toBe(
      "Shrank by 1 item"
    );
  });
});

describe("ops view", () => {
  it("leads with the worst capability and its fix", () => {
    const model = setupModel({
      capabilities: [
        { capability: "events", status: "ready", findingIds: [] },
        { capability: "review_gate", status: "unavailable", findingIds: ["f1"], fix: "Set X" },
        { capability: "ai_planning", status: "degraded", findingIds: ["f2"] },
      ],
    });
    expect(model.rows.map((r) => r.capability)).toEqual(["review_gate", "ai_planning", "events"]);
    expect(model.verdict).toMatchObject({ label: "Needs setup", tone: "bad" });
    expect(setupModel({ capabilities: [] }).verdict.label).toBe("Unknown");
  });

  it("explains read-only mode and an unidentified viewer", () => {
    const policy = policyModel({
      actions: { readOnly: true, deny: ["manage_project.delete"], source: "MCP_READ_ONLY" },
      stale: {
        insightsAndBriefs: { defaultMinutes: 30, perRole: { reviewer: 60 } },
        reclaim: { enabled: false, afterMinutes: 60 },
      },
      team: {
        source: "registry",
        updatedAt: "2026-03-01T00:00:00Z",
        workLoop: { requireReview: true, requireLinkedPr: false, reviewerRoleRequired: false },
        insights: { ackTtlHours: 168, thresholds: {} },
        insightThresholds: { effective: DEFAULT_INSIGHT_THRESHOLDS, overridden: [] },
      },
      audit: { enabled: true },
      review: { slaHours: 24 },
      repos: { configured: "acme/app", allowList: ["acme/*"] },
    });
    expect(policy.mode.label).toBe("Read-only");
    expect(policy.workLoop.map((f) => f.on)).toEqual([true, false, false]);
    expect(policy.stale).toContain("reviewer 1 h");
    expect(policy.reviewSla).toContain("24 h");
    expect(policy.repos.summary).toContain("1 allow-listed entry");
    expect(
      authModel({
        owner: "o",
        repo: "r",
        projectId: null,
        version: "1",
        roles: [],
        features: {},
        authMode: "none",
      })
    ).toMatchObject({ actor: "Not identified" });
  });

  it("summarises the audit with failures loudest and marks the default project", () => {
    const base = {
      window: { from: "2026-03-01T00:00:00Z", to: "2026-03-08T00:00:00Z" },
      byActor: [
        { key: "x", count: 4 },
        { key: "y", count: 1 },
      ],
      byTool: [],
    };
    expect(
      auditModel({
        ...base,
        total: 5,
        refusals: [{ key: "t.a: DENIED", count: 2 }],
        errors: [{ key: "t.b: E", count: 1 }],
      }).headline.tone
    ).toBe("bad");
    expect(auditModel({ ...base, total: 5, refusals: [], errors: [] }).headline.tone).toBe("good");
    expect(
      auditModel({ ...base, total: 5, refusals: [], errors: [] }).byActor.map((r) => r.share)
    ).toEqual([100, 25]);
    const rows = projectRows(
      {
        items: [
          {
            id: "P2",
            title: "B",
            number: 2,
            url: "u",
            closed: false,
            updatedAt: "2026-03-01T00:00:00Z",
          },
          {
            id: "P1",
            title: "A",
            number: 1,
            url: "u",
            closed: true,
            updatedAt: "2026-03-01T00:00:00Z",
          },
        ],
      } as never,
      "P1"
    );
    expect(rows.map((r) => [r.id, r.isDefault, r.state])).toEqual([
      ["P1", true, "Closed"],
      ["P2", false, "Active"],
    ]);
  });
});
