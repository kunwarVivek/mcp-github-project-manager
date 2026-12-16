import { describe, expect, it } from "vitest";
import type {
  InflightEtasBrief,
  PolicyVsActualBrief,
  SprintPlanPreviewBrief,
  StatusDelta,
} from "../../../../src/domain/briefs";
import { DEFAULT_INSIGHT_THRESHOLDS } from "../../../../src/domain/insights/thresholds";
import { etaModel, policyActualModel } from "../../../../ui/src/lib/em";
import { thresholdLabel, thresholdsModel, thresholdValue } from "../../../../ui/src/lib/opsView";
import { planPreviewModel, statusDeltaModel } from "../../../../ui/src/lib/pm";

const NOW = new Date("2026-12-16T12:00:00Z");
const at = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000).toISOString();
const ref = (number: number, title = `Task ${number}`) => ({
  number,
  title,
  url: `https://github.com/o/r/issues/${number}`,
});

const envelope = {
  generatedAt: NOW.toISOString(),
  projectId: "PVT_1",
  snapshot: {
    takenAt: NOW.toISOString(),
    complete: true,
    truncation: { notes: [] },
    graphqlCost: 1,
  },
  caveats: [],
  nextActions: [],
} as unknown as Omit<InflightEtasBrief, "basis" | "items" | "total" | "agents">;

describe("planPreviewModel", () => {
  const brief = (over: Partial<SprintPlanPreviewBrief["plan"]> = {}): SprintPlanPreviewBrief => ({
    ...envelope,
    sprint: { id: "it-1", title: "Sprint 15" },
    plan: {
      unit: "points",
      velocity: { average: 20, last: 18, sprintsSampled: 3 },
      capacity: 20,
      carryOver: { refs: ["#1"], size: 5 },
      proposed: ["#2", "#3"],
      deferred: ["#4"],
      committed: 18,
      overcommit: { isOvercommitted: true, by: 6 },
      ...over,
    },
    exclusions: [{ ref: "#4", reason: "size 8 points exceeds the 2 left." }],
    notReady: { blocked: 3, claimed: 0, inReview: 1 },
    unestimated: ["#3"],
  });

  it("shows what goes in, the capacity fit and why each left-out item was left out", () => {
    const model = planPreviewModel(brief());
    expect(model.verdict).toMatchObject({ label: "Full", tone: "warn" });
    expect(model.committedLine).toBe("18 of 20 points committed");
    expect(model.percent).toBe(90);
    expect(model.capacity).toContain("average of the last 3 sprints");
    expect(model.carryOver.map((r) => r.number)).toEqual([1]);
    expect(model.proposed.map((r) => r.number)).toEqual([2, 3]);
    expect(model.leftOut).toEqual([
      { ref: "#4", number: 4, reason: "size 8 points exceeds the 2 left." },
    ]);
    expect(model.overBy).toBe(6);
    expect(model.notReadyLine).toBe("3 blocked, 1 in review");
  });

  it("says Fits only when nothing is left out, and flags carry-over beyond capacity", () => {
    expect(planPreviewModel(brief({ deferred: [] })).verdict).toMatchObject({
      label: "Fits",
      tone: "good",
    });
    const over = planPreviewModel(
      brief({ carryOver: { refs: ["#1"], size: 25 }, proposed: [], committed: 25 })
    );
    expect(over.verdict).toMatchObject({ label: "Over capacity", tone: "bad" });
    expect(over.verdict.reason).toContain("5 points over");
    expect(over.percent).toBe(100);
  });

  it("does not invent a capacity basis and reports an empty plan as nothing to plan", () => {
    const none = planPreviewModel(
      brief({
        velocity: { average: 0, sprintsSampled: 0 },
        capacity: 0,
        carryOver: { refs: [], size: 0 },
        proposed: [],
        deferred: [],
        committed: 0,
        overcommit: { isOvercommitted: false, by: 0 },
      })
    );
    expect(none.hasPlan).toBe(false);
    expect(none.verdict.label).toBe("Nothing to plan");
    expect(none.capacity).toContain("no sprint history");
    expect(none.percent).toBe(0);
  });
});

describe("statusDeltaModel", () => {
  const delta = (over: Partial<StatusDelta> = {}): StatusDelta => ({
    since: { postedAt: at(-72), status: "ON_TRACK" },
    shipped: [ref(1, "Budget gate")],
    shippedTotal: 4,
    newRisks: ["milestone v2: 3 days late"],
    resolvedRisks: [],
    slipped: [{ title: "v1", dueOn: "2026-12-14T00:00:00Z", daysOverdue: 2 }],
    statusChange: { from: "ON_TRACK", to: "AT_RISK" },
    ...over,
  });

  it("puts trouble before good news and counts what the brief cut", () => {
    const model = statusDeltaModel(delta(), NOW);
    expect(model.sections.map((s) => s.key)).toEqual(["slipped", "newRisks", "shipped"]);
    expect(model.statusChange).toBe("Status moved from On track to At risk");
    expect(model.since).toBe("3 d ago");
    expect(model.sections[0].items[0].text).toBe("v1 was due 2026-12-14, 2 days overdue");
    expect(model.sections[2]).toMatchObject({ more: 3 });
    expect(model.summary).toBe("1 slipped, 1 new risk, 4 shipped");
    expect(model.quiet).toBe(false);
  });

  it("is quiet only when status, risks, dates and shipped work are all unchanged", () => {
    const quiet = statusDeltaModel(
      delta({
        shipped: [],
        shippedTotal: 0,
        newRisks: [],
        slipped: [],
        statusChange: undefined,
      }),
      NOW
    );
    expect(quiet).toMatchObject({ quiet: true, summary: "Nothing changed", sections: [] });
    const moved = statusDeltaModel(
      delta({ shipped: [], shippedTotal: 0, newRisks: [], slipped: [] }),
      NOW
    );
    expect(moved.quiet).toBe(false);
  });
});

describe("etaModel", () => {
  const eta = (over: Partial<InflightEtasBrief> = {}): InflightEtasBrief => ({
    ...envelope,
    basis: { sampleSize: 12, windowDays: 30, p50Hours: 4, p85Hours: 9 },
    items: [
      {
        task: { ...ref(1), owner: "a1" },
        pace: "on_pace",
        startedAt: at(-1),
        spentHours: 1,
        expectedAt: at(3),
        slowTailAt: at(8),
      },
      {
        task: { ...ref(2), owner: "a2" },
        pace: "past_slow_tail",
        startedAt: at(-12),
        spentHours: 12,
        slowTailAt: at(-3),
      },
    ],
    total: 2,
    agents: [
      { agentId: "a1", items: 1, pastTypical: 0, firstDoneAt: at(3), allDoneAt: at(3) },
      { agentId: "a2", items: 1, pastTypical: 1 },
    ],
    ...over,
  });

  it("leads with the item past the slow tail and gives it no date", () => {
    const model = etaModel(eta(), NOW);
    expect(model.verdict).toMatchObject({ label: "Running long", tone: "bad" });
    expect(model.groups.map((g) => g.pace)).toEqual(["past_slow_tail", "on_pace"]);
    expect(model.groups[0].items[0].expected).toBeUndefined();
    expect(model.groups[1].items[0]).toMatchObject({ number: 1, expected: "in 3 h" });
    expect(model.basis).toBe("Based on 12 items closed in 30 days: typical 4 h, slow tail 9 h.");
    expect(model.agents[0].finish).toBe("Done in 3 h");
    expect(model.agents[1]).toMatchObject({ running: "1 past typical", finish: undefined });
  });

  it("is honest about having no basis and about an empty fleet", () => {
    const noBasis = etaModel(
      eta({
        basis: undefined,
        items: [{ task: ref(1), pace: "unknown", startedAt: at(-1), spentHours: 1 }],
        total: 1,
        agents: [],
      }),
      NOW
    );
    expect(noBasis.verdict.label).toBe("No estimate yet");
    expect(noBasis.basis).toBeUndefined();
    expect(etaModel(eta({ items: [], total: 0, agents: [] }), NOW).verdict.label).toBe(
      "Nothing in flight"
    );
    expect(etaModel(eta({ total: 7 }), NOW).more).toBe(5);
  });
});

describe("policyActualModel", () => {
  type Row = PolicyVsActualBrief["rows"][number];
  const row = (over: Partial<Row>): Row => ({
    key: "wip_limit",
    label: "Work in progress per owner",
    unit: "items",
    limit: 3,
    actual: 4,
    breaches: 1,
    status: "breached",
    overridden: true,
    offenders: [{ subject: "a1", value: 4 }],
    ...over,
  });

  it("sets the limit beside the actual in its unit, breached first, and marks a changed limit", () => {
    const model = policyActualModel({
      ...envelope,
      breached: 1,
      rows: [
        row({
          key: "stale_agent",
          status: "within",
          breaches: 0,
          overridden: false,
          unit: "minutes",
          limit: 30,
          actual: 12,
          offenders: [],
        }),
        row({}),
        row({
          key: "review_sla",
          status: "idle",
          breaches: 0,
          unit: "hours",
          limit: 24,
          actual: undefined,
          offenders: [],
        }),
      ],
    });
    expect(model.verdict).toMatchObject({ label: "Limits breached", tone: "bad" });
    expect(model.rows.map((r) => r.key)).toEqual(["wip_limit", "stale_agent", "review_sla"]);
    expect(model.rows[0]).toMatchObject({
      limit: "3 items",
      actual: "4 items",
      status: "Breached",
      overridden: true,
    });
    expect(model.rows[1]).toMatchObject({ limit: "30 min", actual: "12 min", overridden: false });
    // A limit nothing measures is not "within".
    expect(model.rows[2]).toMatchObject({
      actual: "Nothing to measure",
      status: "Nothing to measure",
    });
  });

  it("reports within limits only when something was actually measured", () => {
    const within = policyActualModel({
      ...envelope,
      breached: 0,
      rows: [row({ status: "within", breaches: 0, offenders: [] })],
    });
    expect(within.verdict.label).toBe("Within limits");
    const nothing = policyActualModel({
      ...envelope,
      breached: 0,
      rows: [row({ status: "idle", breaches: 0, actual: undefined, offenders: [] })],
    });
    expect(nothing.verdict.label).toBe("Nothing measured");
  });

  it("links a task offender to its number and keeps an agent offender as its id", () => {
    const model = policyActualModel({
      ...envelope,
      breached: 1,
      rows: [
        row({
          key: "review_sla",
          unit: "hours",
          limit: 12,
          actual: 18,
          offenders: [
            { subject: "#240", value: 18, ref: ref(240) },
            { subject: "a1", value: 14 },
          ],
        }),
      ],
    });
    expect(model.rows[0].offenders).toEqual([
      { subject: "#240", value: "18 h", number: 240 },
      { subject: "a1", value: "14 h", number: undefined },
    ]);
  });
});

describe("thresholdsModel", () => {
  it("lists the team's changes first and marks only those as overridden", () => {
    const model = thresholdsModel({
      effective: { ...DEFAULT_INSIGHT_THRESHOLDS, wipLimit: 3, reviewQueueHours: 12 },
      overridden: ["wipLimit", "reviewQueueHours"],
    });
    expect(model.changed.map((r) => r.key)).toEqual(["wipLimit", "reviewQueueHours"]);
    expect(model.changed.every((r) => r.overridden)).toBe(true);
    expect(model.defaults.some((r) => r.overridden)).toBe(false);
    expect(model.changed.length + model.defaults.length).toBe(
      Object.keys(DEFAULT_INSIGHT_THRESHOLDS).length
    );
    expect(model.summary).toBe(
      `2 of ${Object.keys(DEFAULT_INSIGHT_THRESHOLDS).length} thresholds changed by the team`
    );
    expect(model.changed[1].value).toBe("12 h");
  });

  it("says every threshold is at its default when none was overridden", () => {
    const model = thresholdsModel({ effective: DEFAULT_INSIGHT_THRESHOLDS, overridden: [] });
    expect(model.changed).toEqual([]);
    expect(model.summary).toMatch(/^All \d+ thresholds are at their defaults$/);
  });

  it("formats each value in the unit its name carries", () => {
    expect(thresholdValue("stalledItemDays", 5)).toBe("5 days");
    expect(thresholdValue("claimWithoutProgressMinutes", 120)).toBe("2 h");
    expect(thresholdValue("sprintBehindAtRisk", 0.2)).toBe("20%");
    expect(thresholdValue("singlePointShare", 0.6)).toBe("60%");
    expect(thresholdValue("cycleTimeP90Multiple", 2)).toBe("2 ×");
    expect(thresholdValue("wipLimit", 5)).toBe("5");
    expect(thresholdLabel("cycleTimeP90Multiple")).toBe("Cycle time p90 multiple");
  });
});
