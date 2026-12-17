import { describe, expect, it } from "vitest";
import {
  budgetRows,
  groupAttentionByAgent,
  groupBlockers,
  milestoneRows,
} from "../../../../ui/src/lib/briefs";
import { formatEvidence, summarizeDigest, toInsightCards } from "../../../../ui/src/lib/digest";
import { formatMinutes, humanize, pluralize } from "../../../../ui/src/lib/format";
import { sortByHealth } from "../../../../ui/src/lib/health";
import {
  attentionFromWire,
  mergeLiveAttention,
  type RosterEntry,
} from "../../../../ui/src/lib/models";
import { visibleRoles, visibleViews } from "../../../../ui/src/lib/roles";
import { correctedHash, hrefFor, resolveRoute } from "../../../../ui/src/lib/routes";
import type { Insight } from "../../../domain/insights/types";

const NOW = new Date("2026-03-10T12:00:00Z");
const next = {
  tool: "manage_issues",
  args: { action: "get", issueNumber: 7 },
  effect: "read" as const,
  reason: "Read it",
};

function insight(over: Partial<Insight> = {}): Insight {
  return {
    id: "i1",
    family: "flow_blockers",
    type: "blocked_chain",
    severity: "high",
    score: 77.6,
    headline: "Three issues are blocked behind #7",
    evidence: [{ metric: "blocked_items", value: 3, threshold: 2, window: "7d" }],
    subject: { kind: "issue", ref: "#7", title: "Callback" },
    relatedSubjects: [{ kind: "issue", ref: "#8" }],
    roles: ["pm"],
    next: [next],
    firstSeenAt: "2026-03-10T10:00:00Z",
    ...over,
  };
}

describe("attention cards", () => {
  it("keeps the server's ranking and shows evidence and a copyable call", () => {
    const [a, b] = toInsightCards([insight(), insight({ id: "i2", score: 90 })], NOW);
    expect(a?.id).toBe("i1");
    expect(b?.id).toBe("i2");
    expect(a).toMatchObject({
      family: "Flow blockers",
      firstSeen: "2 h ago",
      relatedCount: 1,
    });
    expect(a?.evidence).toEqual(["Blocked items: 3 (limit 2), over 7d"]);
    expect(JSON.parse(a?.actions[0]?.text ?? "")).toEqual({
      name: "manage_issues",
      arguments: { action: "get", issueNumber: 7 },
    });
  });

  it("states acknowledgement and an active snooze, but not an expired one", () => {
    const base = { by: "ana", at: "2026-03-10T09:00:00Z", scoreAtAck: 50, insightId: "i1" };
    const [ack] = toInsightCards([insight({ ack: base })], NOW);
    expect(ack?.status).toBe("Acknowledged by ana");
    const snooze = { ...base, until: "2026-03-12T00:00:00Z", scoreAtSnooze: 50 };
    expect(toInsightCards([insight({ snooze })], NOW)[0]?.status).toMatch(
      /^Snoozed until Mar 12, 2026 by ana/
    );
    expect(
      toInsightCards([insight({ snooze: { ...snooze, until: "2026-03-09T00:00:00Z" } })], NOW)[0]
        ?.status
    ).toBeUndefined();
  });

  it("never hides suppressed items silently", () => {
    const s = summarizeDigest({
      items: [insight(), insight({ id: "x", severity: "low" })],
      suppressed: { count: 3, byType: { stalled_item: 2, throughput_drop: 1 } },
    });
    expect(s.bySeverity).toMatchObject({ high: 1, low: 1, critical: 0 });
    expect(s.suppressedLine).toBe(
      "3 items hidden because they were acknowledged, snoozed or below the severity floor (2 stalled items, 1 throughput drop)."
    );
    expect(
      summarizeDigest({ items: [], suppressed: { count: 0, byType: {} } }).suppressedLine
    ).toBeUndefined();
  });
});

describe("attention headline", () => {
  const none = { count: 0, byType: {} };

  it("counts everything visible to the role, not the page", () => {
    const s = summarizeDigest({
      items: [insight(), insight({ id: "b" })],
      suppressed: none,
      total: 40,
    });
    expect(s).toMatchObject({ total: 40, shown: 2, paged: true, atLeast: false });
    expect(summarizeDigest({ items: [insight()], suppressed: none, total: 1 })).toMatchObject({
      total: 1,
      paged: false,
    });
  });

  it("says 'at least' when more exist but the server did not count them", () => {
    const s = summarizeDigest({ items: [insight()], suppressed: none, hasMore: true });
    expect(s).toMatchObject({ total: 1, paged: true, atLeast: true });
  });

  it("keeps the lower-bound notice and the total when a live frame does not carry them", () => {
    const rest = attentionFromWire({
      items: [insight()],
      suppressed: none,
      warnings: [],
      total: 12,
      pageInfo: { hasMore: true },
      snapshot: { truncated: true, truncationNotes: ["issues capped at 500"] },
    });
    const live = attentionFromWire({ items: [insight()], suppressed: none, warnings: [] });
    expect(mergeLiveAttention(live, rest)).toMatchObject({
      total: 12,
      incomplete: "issues capped at 500",
    });
    const own = attentionFromWire({ items: [], suppressed: none, warnings: [], total: 3 });
    expect(mergeLiveAttention(own, rest).total).toBe(3);
  });

  it("words evidence the way a reader would", () => {
    expect(formatEvidence({ metric: "usage_percent", value: 86.5, threshold: 80 })).toBe(
      "Usage percent: 86.5% (limit 80%)"
    );
    expect(formatEvidence({ metric: "graphql_remaining", value: 1950, threshold: 1000 })).toBe(
      "Graphql remaining: 1950 (alert below 1000)"
    );
  });
});

describe("roster verdict", () => {
  const entry = (id: string, state: RosterEntry["health"]["state"], holdsClaim = false) =>
    ({
      agent: { id },
      health: { state, staleLimitMinutes: 30, holdsClaim },
    }) as unknown as RosterEntry;

  it("lists the agents that need a decision first, keeping server order among equals", () => {
    const sorted = sortByHealth([
      entry("idle-1", "idle"),
      entry("work-1", "working"),
      entry("stale-free", "stale"),
      entry("stale-claim", "stale", true),
      entry("out", "exhausted"),
      entry("work-2", "working"),
    ]);
    expect(sorted.map((e) => e.agent.id)).toEqual([
      "out",
      "stale-claim",
      "stale-free",
      "work-1",
      "work-2",
      "idle-1",
    ]);
  });
});

describe("brief view models", () => {
  it("groups several attention reasons under one agent and de-duplicates its actions", () => {
    const rows = groupAttentionByAgent([
      { agentId: "a1", reason: "stale", detail: "no heartbeat", sinceMinutes: 47, next: [next] },
      { agentId: "a1", reason: "blocked", detail: "waiting", next: [next] },
      { agentId: "a2", reason: "budget_exhausted", detail: "out", next: [next] },
    ]);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.reasons.map((r) => r.label)).toEqual(["Stale", "Blocked"]);
    expect(rows[0]?.reasons[0]?.since).toBe("47 min");
    expect(rows[0]?.actions).toHaveLength(1);
  });

  it("clamps the meter but keeps the true over-budget figure", () => {
    const [row] = budgetRows({
      owners: [
        { agentId: "a", totalTokens: 100, usedTokens: 130, usagePercent: 130, state: "exhausted" },
      ],
    });
    expect(row).toMatchObject({ meterPercent: 100, usageLabel: "130%", tone: "bad" });
  });

  it("orders release blockers the way they are cleared and drops empty groups", () => {
    const groups = groupBlockers([
      { kind: "open_issue", ref: "#1", reason: "open" },
      { kind: "failing_ci", ref: "#2", reason: "red", next },
    ]);
    expect(groups.map((g) => g.kind)).toEqual(["failing_ci", "open_issue"]);
    expect(groups[0]?.items[0]?.action?.tool).toBe("manage_issues");
  });

  it("notes slip and scope growth only when history recorded them", () => {
    const base = {
      milestone: { number: 4, title: "v2", dueOn: "2026-03-20T00:00:00Z" },
      verdict: "at_risk" as const,
      rationale: "x",
      progress: { open: 5, closed: 5, percent: 50 },
      nextActions: [],
    };
    const [bare] = milestoneRows([base]);
    expect(bare?.history).toEqual([]);
    const [withHistory] = milestoneRows([
      {
        ...base,
        slipDelta7d: 3,
        scopeAddedSinceBaseline: 2,
        scopeBaselineDay: "2026-03-01",
        originalDueOn: "2026-03-10T00:00:00Z",
      },
    ]);
    expect(withHistory?.history).toEqual([
      "Slipped 3 days in the last 7 days",
      "Scope +2 since Mar 1, 2026",
      "Originally due Mar 10, 2026",
    ]);
  });

  it("describes overdue and late milestones in words", () => {
    const [row] = milestoneRows([
      {
        milestone: { number: 4, title: "v2", dueOn: "2026-03-01T00:00:00Z" },
        verdict: "off_track",
        rationale: "late",
        progress: { open: 5, closed: 5, percent: 50 },
        daysOverdue: 9,
        slipDays: 4,
        projectedFinish: "2026-03-15T00:00:00Z",
        nextActions: [],
      },
    ]);
    expect(row).toMatchObject({
      due: "Mar 1, 2026, 9 days overdue",
      slip: "Projected Mar 15, 2026, 4 days late",
      progress: "5 of 10 closed",
    });
  });
});

describe("formatting and routing", () => {
  it("humanizes identifiers and durations", () => {
    expect(humanize("AT_RISK")).toBe("At risk");
    expect(formatMinutes(0.2)).toBe("under a minute");
    expect(formatMinutes(95)).toBe("1 h 35 min");
    expect(formatMinutes(3 * 24 * 60)).toBe("3 d");
  });

  it("offers only the roles the server lists, plus the platform view, and falls back to the first for an unknown route", () => {
    expect(visibleRoles(["worker", "reviewer", "exec"])).toEqual(["exec", "reviewer"]);
    const views = visibleViews(["worker", "reviewer", "exec"]);
    expect(views).toEqual(["exec", "reviewer", "ops"]);
    expect(resolveRoute("#/reviewer", views)).toEqual({ kind: "reviewer" });
    expect(resolveRoute("#/ops", views)).toEqual({ kind: "ops" });
    expect(resolveRoute("#/pm", views)).toEqual({ kind: "exec" });
    expect(resolveRoute("", views)).toEqual({ kind: "exec" });
    expect(resolveRoute("#/em", [])).toBeUndefined();
    expect(hrefFor({ kind: "pm" })).toBe("#/pm");
  });

  it("corrects an address bar that names no offered view, and leaves a good one alone", () => {
    const views = visibleViews(["exec", "pm"]);
    expect(correctedHash("#/bogus", views)).toBe("#/exec");
    expect(correctedHash("#/em", views)).toBe("#/exec");
    expect(correctedHash("#/pm", views)).toBeUndefined();
    expect(correctedHash("#/pm/agent/x", views)).toBeUndefined();
    expect(correctedHash("#/pm", [])).toBeUndefined();
  });
});

describe("count agreement", () => {
  it("pluralizes a counted noun", () => {
    expect(pluralize(1, "day")).toBe("1 day");
    expect(pluralize(8, "day")).toBe("8 days");
    expect(pluralize(0, "day")).toBe("0 days");
  });

  it("applies to milestone rationales and a budget projection reads as time from now", () => {
    const [row] = milestoneRows([
      {
        milestone: { number: 1, title: "v1", dueOn: "2026-03-20T00:00:00Z" },
        verdict: "off_track",
        rationale: "1 item still open, 3 days past due.",
        progress: { open: 1, closed: 1, percent: 50 },
        daysOverdue: 1,
        nextActions: [],
      },
    ]);
    expect(row?.rationale).toBe("1 item still open, 3 days past due.");
    expect(row?.due).toBe("Mar 20, 2026, 1 day overdue");
    const [budget] = budgetRows(
      {
        owners: [
          {
            agentId: "a",
            totalTokens: 100,
            usedTokens: 90,
            usagePercent: 90,
            state: "warning",
            projectedExhaustionAt: "2026-03-10T15:00:00Z",
          },
        ],
      },
      NOW
    );
    expect(budget?.projection).toBe("Runs out in 3 h");
  });
});
