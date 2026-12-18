import { describe, expect, it } from "vitest";
import {
  applyAck,
  applySnooze,
  bandForScore,
  buildAttentionDigest,
  collapseByCause,
  collapseByRootCause,
  DEFAULT_INSIGHT_BANDS,
  emptyInsightState,
  familyOf,
  INSIGHT_TYPES,
  type Insight,
  InsightSchema,
  InsightStateDocumentSchema,
  insightId,
  isInsightSuppressed,
  pruneInsightState,
  recordFirstSeen,
  resolveRootCause,
  scoreInsight,
  urgencyFromAge,
  urgencyFromHoursToBreach,
  validateBands,
} from "../../../../domain/insights";

const NOW = new Date("2026-12-07T12:00:00Z");

function make(overrides: Partial<Insight> & { ref: string; type?: Insight["type"] }): Insight {
  const type = overrides.type ?? "blocked_chain";
  const subject = overrides.subject ?? { kind: "issue" as const, ref: overrides.ref };
  const { ref: _ref, type: _type, ...rest } = overrides;
  return {
    id: insightId(type, subject),
    family: familyOf(type),
    type,
    severity: "medium",
    score: 40,
    headline: `h ${subject.ref}`,
    evidence: [],
    subject,
    relatedSubjects: [],
    roles: ["pm"],
    next: [{ tool: "manage_issues", args: { action: "get" }, effect: "read", reason: "look" }],
    firstSeenAt: NOW.toISOString(),
    ...rest,
  };
}

describe("scoring", () => {
  it("is monotonic non-decreasing in impact, urgency and confidence", () => {
    const steps = [0, 0.2, 0.4, 0.6, 0.8, 1];
    for (const fixed of steps) {
      for (let i = 1; i < steps.length; i++) {
        const lo = steps[i - 1] as number;
        const hi = steps[i] as number;
        expect(scoreInsight(hi, fixed, 0.8)).toBeGreaterThanOrEqual(scoreInsight(lo, fixed, 0.8));
        expect(scoreInsight(0.8, hi, fixed)).toBeGreaterThanOrEqual(scoreInsight(0.8, lo, fixed));
        expect(scoreInsight(fixed, 0.8, hi)).toBeGreaterThanOrEqual(scoreInsight(fixed, 0.8, lo));
      }
    }
  });

  it("stays within 0..100 for out-of-range and NaN inputs", () => {
    expect(scoreInsight(5, 5, 5)).toBe(100);
    expect(scoreInsight(-1, 1, 1)).toBe(0);
    expect(scoreInsight(Number.NaN, 1, 1)).toBe(0);
  });

  it("banding is monotonic and respects configured thresholds", () => {
    const order = ["low", "medium", "high", "critical"];
    let last = -1;
    for (let s = 0; s <= 100; s++) {
      const rank = order.indexOf(bandForScore(s));
      expect(rank).toBeGreaterThanOrEqual(last);
      last = rank;
    }
    expect(bandForScore(74)).toBe("high");
    expect(bandForScore(75)).toBe("critical");
    expect(bandForScore(60, { critical: 90, high: 70, medium: 30 })).toBe("medium");
    expect(validateBands(DEFAULT_INSIGHT_BANDS)).toBe(true);
    expect(validateBands({ critical: 50, high: 50, medium: 10 })).toBe(false);
  });

  it("age urgency grows with how far past the threshold, and stays in (0,1]", () => {
    const u = [0, 0.5, 1, 3, 10].map(urgencyFromAge);
    expect(u[0]).toBeGreaterThan(0);
    for (let i = 1; i < u.length; i++) expect(u[i]).toBeGreaterThanOrEqual(u[i - 1] ?? 0);
    expect(u[3]).toBe(1);
    expect(u[4]).toBe(1);
  });

  it("urgency grows as time-to-breach shrinks", () => {
    const u = [500, 100, 48, 10, 0].map(urgencyFromHoursToBreach);
    expect([...u].sort((a, b) => a - b)).toEqual(u);
    expect(urgencyFromHoursToBreach(undefined)).toBe(0.2);
  });
});

describe("insight identity and schema", () => {
  it("id is stable across score/headline/time and normalises the ref", () => {
    const a = insightId("agent_stale", { kind: "agent", ref: " Agent-7 " });
    expect(a).toBe(insightId("agent_stale", { kind: "agent", ref: "agent-7" }));
    expect(a).not.toBe(insightId("agent_blocked", { kind: "agent", ref: "agent-7" }));
  });

  it("every type maps to exactly one family and the schema enforces it", () => {
    expect(INSIGHT_TYPES.length).toBeGreaterThanOrEqual(20);
    expect(InsightSchema.safeParse(make({ ref: "#1" })).success).toBe(true);
    expect(InsightSchema.safeParse({ ...make({ ref: "#1" }), family: "platform" }).success).toBe(
      false
    );
  });

  it("requires at least one next action", () => {
    expect(InsightSchema.safeParse({ ...make({ ref: "#1" }), next: [] }).success).toBe(false);
  });
});

describe("root-cause grouping", () => {
  // #3 blocked by #2, #2 blocked by #1, #9 independent.
  const causes = new Map([
    ["#3", "#2"],
    ["#2", "#1"],
  ]);

  it("resolves a chain to its root and survives cycles", () => {
    expect(resolveRootCause("#3", causes)).toBe("#1");
    expect(resolveRootCause("#9", causes)).toBe("#9");
    expect(
      resolveRootCause(
        "#b",
        new Map([
          ["#a", "#b"],
          ["#b", "#a"],
        ])
      )
    ).toBe("#a");
  });

  it("collapses a blocked chain into one insight on the root, keeping the others as related", () => {
    const out = collapseByRootCause(
      [
        make({ ref: "#3", score: 30 }),
        make({ ref: "#2", score: 80, severity: "critical" }),
        make({ ref: "#1", score: 20 }),
        make({ ref: "#9", score: 50 }),
      ],
      causes
    );
    expect(out).toHaveLength(2);
    const root = out.find((i) => i.subject.ref === "#1") as Insight;
    expect(root.id).toBe(insightId("blocked_chain", { kind: "issue", ref: "#1" }));
    expect(root.score).toBe(80);
    expect(root.severity).toBe("critical");
    expect(root.relatedSubjects.map((s) => s.ref).sort()).toEqual(["#2", "#3"]);
    expect(out.find((i) => i.subject.ref === "#9")?.relatedSubjects).toEqual([]);
  });

  it("keeps a collapsed group's id when the root is not a member and member scores swap", () => {
    // #3 and #2 are both blocked (root #1 raises nothing): an ack on the group
    // must still match after the members' scores change places.
    const before = collapseByRootCause(
      [make({ ref: "#3", score: 30 }), make({ ref: "#2", score: 80 })],
      causes
    );
    const after = collapseByRootCause(
      [make({ ref: "#3", score: 90 }), make({ ref: "#2", score: 10 })],
      causes
    );
    expect(before).toHaveLength(1);
    expect(after).toHaveLength(1);
    expect(after[0]?.id).toBe(before[0]?.id);
    expect(after[0]?.score).toBe(90);
  });

  it("never merges insights of different types", () => {
    const out = collapseByRootCause(
      [make({ ref: "#2" }), make({ ref: "#1", type: "stalled_item" })],
      causes
    );
    expect(out).toHaveLength(2);
  });
});

describe("attention digest and state", () => {
  it("ranks by score and pages the rest by cursor; suppressed counts only what ack, snooze or severity hid", () => {
    const insights = [
      make({ ref: "#1", score: 10 }),
      make({ ref: "#2", score: 90 }),
      make({ ref: "#3", score: 60, type: "stalled_item" }),
      make({ ref: "#4", score: 5, type: "stalled_item" }),
    ];
    const d = buildAttentionDigest({ role: "pm", insights, now: NOW, limit: 2 });
    expect(d.items.map((i) => i.subject.ref)).toEqual(["#2", "#3"]);
    expect(d.suppressed).toEqual({ count: 0, byType: {} });
    expect(d.total).toBe(4);
    expect(d.pageInfo.hasMore).toBe(true);
    const next = buildAttentionDigest({
      role: "pm",
      insights,
      now: NOW,
      limit: 2,
      cursor: d.pageInfo.nextCursor,
    });
    expect(next.items.map((i) => i.subject.ref)).toEqual(["#1", "#4"]);
    expect(next.pageInfo.hasMore).toBe(false);
  });

  it("equal scores rank the longest-standing first", () => {
    const young = make({ ref: "#1", score: 50, type: "stalled_item" });
    const old = make({ ref: "#2", score: 50, type: "stalled_item" });
    const state = {
      ...emptyInsightState(NOW),
      firstSeen: {
        [young.id]: "2026-12-07T10:00:00.000Z",
        [old.id]: "2026-12-01T10:00:00.000Z",
      },
    };
    const d = buildAttentionDigest({
      role: "pm",
      insights: [young, old],
      now: NOW,
      limit: 1,
      state,
    });
    expect(d.items.map((i) => i.subject.ref)).toEqual(["#2"]);
  });

  it("only includes insights addressed to the role and honours minSeverity", () => {
    const insights = [
      make({ ref: "#1", roles: ["exec"], score: 80, severity: "critical" }),
      make({ ref: "#2", roles: ["pm"], score: 30, severity: "medium" }),
    ];
    expect(buildAttentionDigest({ role: "exec", insights, now: NOW }).items).toHaveLength(1);
    const pm = buildAttentionDigest({ role: "pm", insights, now: NOW, minSeverity: "high" });
    expect(pm.items).toHaveLength(0);
    expect(pm.suppressed.count).toBe(1);
  });

  it("an ack or snooze hides an insight until its score worsens by 20", () => {
    const insight = make({ ref: "#1", score: 50 });
    let state = applySnooze(
      emptyInsightState(NOW),
      { insightId: insight.id, by: "pm", until: "2026-12-10T00:00:00Z", scoreAtSnooze: 50 },
      NOW
    );
    const hidden = buildAttentionDigest({ role: "pm", insights: [insight], now: NOW, state });
    expect(hidden.items).toHaveLength(0);
    expect(hidden.suppressed.count).toBe(1);
    const worse = buildAttentionDigest({
      role: "pm",
      insights: [{ ...insight, score: 72 }],
      now: NOW,
      state,
    });
    expect(worse.items).toHaveLength(1);

    state = applyAck(
      emptyInsightState(NOW),
      { insightId: insight.id, by: "pm", scoreAtAck: 50 },
      NOW
    );
    expect(
      buildAttentionDigest({ role: "pm", insights: [insight], now: NOW, state }).items
    ).toHaveLength(0);
  });

  it("an expired snooze no longer hides, and cannot be created in the past", () => {
    const insight = make({ ref: "#1", score: 50 });
    const state = applySnooze(
      emptyInsightState(NOW),
      { insightId: insight.id, by: "pm", until: "2026-12-07T13:00:00Z", scoreAtSnooze: 50 },
      NOW
    );
    const later = new Date("2026-12-07T14:00:00Z");
    expect(
      buildAttentionDigest({ role: "pm", insights: [insight], now: later, state }).items
    ).toHaveLength(1);
    expect(() =>
      applySnooze(
        emptyInsightState(NOW),
        { insightId: "x", by: "pm", until: "2026-12-01T00:00:00Z", scoreAtSnooze: 1 },
        NOW
      )
    ).toThrow(RangeError);
  });

  it("first-seen is recorded once and resolved insights are pruned", () => {
    const s1 = recordFirstSeen(emptyInsightState(NOW), ["a", "b"], NOW);
    const s2 = recordFirstSeen(s1, ["a", "c"], new Date("2026-12-08T00:00:00Z"));
    expect(s2.firstSeen.a).toBe(NOW.toISOString());
    expect(Object.keys(s2.firstSeen).sort()).toEqual(["a", "b", "c"]);
    const pruned = pruneInsightState(s2, new Set(["a"]), NOW);
    expect(Object.keys(pruned.firstSeen)).toEqual(["a"]);
  });

  it("the persisted document round-trips through its schema", () => {
    const doc = applyAck(
      recordFirstSeen(emptyInsightState(NOW), ["a"], NOW),
      { insightId: "a", by: "x", scoreAtAck: 10 },
      NOW
    );
    expect(InsightStateDocumentSchema.parse(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
  });
});

describe("wave 3 insight additions", () => {
  const NEW_TYPES = {
    agent_stale_soon: "agent_health",
    claim_at_risk: "agent_health",
    review_sla_forecast: "review_quality",
    release_unlikely: "delivery_risk",
    scope_creep: "delivery_risk",
    single_point_of_failure: "agent_health",
    backlog_unprioritized: "backlog",
    backlog_unestimated: "backlog",
    backlog_stale: "backlog",
    backlog_orphaned: "backlog",
  } as const;

  it("new types are valid insight types in their family", () => {
    for (const [type, family] of Object.entries(NEW_TYPES)) {
      expect(INSIGHT_TYPES).toContain(type);
      expect(familyOf(type as Insight["type"])).toBe(family);
    }
    const ok = make({ ref: "#1", type: "backlog_stale" });
    expect(InsightSchema.safeParse(ok).success).toBe(true);
  });

  it("validates a decision and rejects one without options", () => {
    const base = make({ ref: "#1" });
    const decision = {
      question: "Cut scope or move the date?",
      options: [
        { label: "Cut scope", consequence: "Ships on time without 3 items" },
        {
          label: "Move date",
          consequence: "Slips 6 days",
          next: { tool: "manage_milestones", args: {}, effect: "write", reason: "re-baseline" },
        },
      ],
      decideBy: "2026-12-10T00:00:00Z",
      owner: { role: "pm" },
    };
    expect(InsightSchema.safeParse({ ...base, decision }).success).toBe(true);
    expect(
      InsightSchema.safeParse({ ...base, decision: { ...decision, options: [] } }).success
    ).toBe(false);
  });

  it("an expired ack reveals the insight again; an unexpired one still hides it", () => {
    const insight = make({ ref: "#1", score: 40 });
    const acked = applyAck(
      emptyInsightState(NOW),
      { insightId: insight.id, by: "pm1", role: "pm", scoreAtAck: 40, ttlHours: 24 },
      NOW
    );
    const ack = acked.acks[`pm|${insight.id}`];
    expect(ack?.expiresAt).toBe("2026-12-08T12:00:00.000Z");
    const inHours = (h: number) => new Date(NOW.getTime() + h * 3_600_000);
    expect(isInsightSuppressed(insight, acked, inHours(23), "pm")).toBe(true);
    expect(isInsightSuppressed(insight, acked, inHours(25), "pm")).toBe(false);
    expect(
      buildAttentionDigest({ role: "pm", insights: [insight], state: acked, now: inHours(25) })
        .items
    ).toHaveLength(1);
    expect(pruneInsightState(acked, new Set([insight.id]), inHours(25)).acks).toEqual({});
  });

  it("an ack without ttlHours never expires; a non-positive ttl is refused", () => {
    const insight = make({ ref: "#1" });
    const acked = applyAck(
      emptyInsightState(NOW),
      { insightId: insight.id, by: "pm1", role: "pm", scoreAtAck: 40 },
      NOW
    );
    expect(isInsightSuppressed(insight, acked, new Date("2030-01-01T00:00:00Z"), "pm")).toBe(true);
    expect(() =>
      applyAck(
        emptyInsightState(NOW),
        { insightId: insight.id, by: "pm1", scoreAtAck: 40, ttlHours: 0 },
        NOW
      )
    ).toThrow(RangeError);
  });

  describe("collapseByCause", () => {
    const exhausted = make({
      ref: "agent-x",
      type: "budget_exhausted",
      subject: { kind: "agent", ref: "agent-x" },
      severity: "critical",
      score: 90,
      roles: ["orchestrator"],
    });
    const blocked = make({
      ref: "agent-x",
      type: "agent_blocked",
      subject: { kind: "agent", ref: "agent-x" },
      roles: ["em"],
    });
    const claim = make({
      ref: "#7",
      type: "claim_without_progress",
      agentIds: ["agent-x"],
    });
    const otherClaim = make({ ref: "#8", type: "claim_without_progress", agentIds: ["agent-y"] });

    it("folds an exhausted agent's blocked and stalled-claim insights into it, keeping their ids", () => {
      const out = collapseByCause([blocked, claim, otherClaim, exhausted]);
      expect(out.map((i) => i.id)).toEqual([otherClaim.id, exhausted.id]);
      const root = out[1] as Insight;
      expect(root.foldedIds).toEqual([blocked.id, claim.id].sort());
      expect(root.relatedSubjects.map((s) => s.ref)).toEqual(["#7"]);
      expect(root.roles).toEqual(expect.arrayContaining(["orchestrator", "em", "pm"]));
      expect(root.severity).toBe("critical");
      expect(InsightSchema.safeParse(root).success).toBe(true);
    });

    it("is idempotent and input-order independent", () => {
      const once = collapseByCause([claim, exhausted, blocked]);
      expect(collapseByCause(once)).toEqual(once);
      expect(collapseByCause([blocked, exhausted, claim])).toEqual(once);
    });

    it("does not fold across different repos", () => {
      const url = (repo: string, tail: string) => `https://github.com/${repo}/${tail}`;
      const rootB = make({
        ref: "#1",
        type: "blocked_chain",
        subject: { kind: "issue", ref: "#1", url: url("org/b", "issues/1") },
      });
      const msA = make({
        ref: "9",
        type: "milestone_at_risk",
        subject: { kind: "milestone", ref: "9", url: url("org/a", "milestone/9") },
        evidence: [{ metric: "root_cause", value: "#1" }],
      });
      expect(collapseByCause([rootB, msA]).map((i) => i.id)).toEqual([rootB.id, msA.id]);

      const msB = make({
        ref: "10",
        type: "milestone_at_risk",
        subject: { kind: "milestone", ref: "10", url: url("org/b", "milestone/10") },
        evidence: [{ metric: "root_cause", value: "#1" }],
      });
      const out = collapseByCause([rootB, msA, msB]);
      expect(out.map((i) => i.id)).toEqual([rootB.id, msA.id]);
      expect(out[0]?.foldedIds).toEqual([msB.id]);
    });
  });
});
