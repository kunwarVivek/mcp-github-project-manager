import { describe, expect, it } from "vitest";
import type { ProjectSnapshot } from "../../../../../domain/insights/snapshot";
import {
  DEFAULT_INSIGHT_THRESHOLDS,
  describeInsightThresholds,
  INSIGHT_THRESHOLD_KEYS,
  type InsightThresholdKey,
  InsightThresholdOverridesSchema,
} from "../../../../../domain/insights/thresholds";
import { INSIGHT_TYPES } from "../../../../../domain/insights/types";
import {
  applyOpsPolicyPatch,
  defaultOpsPolicyDocument,
  OpsPolicyPatchSchema,
} from "../../../../../domain/policy";
import { DETECTORS, resolveInsightPolicy } from "../../../../../services/insights/detectors";
import { describePolicy } from "../../../../../services/ops/policy-report";
import { agent, ago, DAY, healthySnapshot, inFuture, item, MIN, NOW } from "../snapshotFixture";
import { FIRING, withHealthy } from "./firingScenarios";

const budgetSnapshot = () =>
  withHealthy({
    agents: [
      agent({
        id: "a1",
        currentTaskId: "50",
        lastHeartbeat: ago(5 * MIN),
        budget: { used: 850, total: 1000, ownerId: "a1" },
      }),
    ],
  });

const claimSnapshot = () =>
  withHealthy({
    agents: [
      agent({
        id: "a1",
        currentTaskId: "50",
        lastHeartbeat: ago(5 * MIN),
        budget: { used: 500, total: 1000, ownerId: "a1", lastResetAt: ago(10 * 60 * MIN) },
      }),
    ],
  });

const chainSnapshot = () =>
  withHealthy({
    milestones: [
      {
        number: 2,
        title: "v2",
        dueOn: inFuture(30 * DAY),
        state: "open",
        openIssues: 4,
        closedIssues: 0,
      },
    ],
    items: [
      ...healthySnapshot().items,
      item({ number: 600, milestoneNumber: 2, claimedBy: "a1", status: "In Progress" }),
      item({ number: 601, milestoneNumber: 2, blockedBy: [{ number: 600, state: "open" }] }),
      item({ number: 602, milestoneNumber: 2, blockedBy: [{ number: 600, state: "open" }] }),
      item({ number: 603, milestoneNumber: 2 }),
    ],
  });

/** Every insight any detector raises on the firing scenarios or the healthy project, as plain text. */
function allFindings(
  snapshots: readonly ProjectSnapshot[],
  overrides: Partial<Record<InsightThresholdKey, number>>
): string {
  const policy = resolveInsightPolicy({ thresholds: overrides });
  return JSON.stringify(
    snapshots.map((snap) => INSIGHT_TYPES.map((type) => DETECTORS[type](snap, policy, NOW)))
  );
}

describe("insight thresholds: team overrides", () => {
  it("every tunable threshold changes what some detector raises (none is a dead setting)", () => {
    // Detectors are pure, so one set of snapshots serves every policy.
    const snapshots = [
      healthySnapshot(),
      ...INSIGHT_TYPES.map((type) => FIRING[type]()),
      budgetSnapshot(),
      claimSnapshot(),
      chainSnapshot(),
    ];
    const baseline = allFindings(snapshots, {});
    const dead = INSIGHT_THRESHOLD_KEYS.filter((key) => {
      const def = DEFAULT_INSIGHT_THRESHOLDS[key];
      return (
        allFindings(snapshots, { [key]: def / 1000 }) === baseline &&
        allFindings(snapshots, { [key]: def * 1000 }) === baseline
      );
    });
    expect(dead).toEqual([]);
  });

  it("stalledItemDays decides whether an idle in-progress item is stalled", () => {
    const snap = withHealthy({
      items: [
        ...healthySnapshot().items,
        item({ number: 900, status: "In Progress", updatedAt: ago(2 * DAY) }),
      ],
    });
    const stalled = (days?: number) =>
      DETECTORS.stalled_item(
        snap,
        resolveInsightPolicy(days === undefined ? {} : { thresholds: { stalledItemDays: days } }),
        NOW
      ).some((i) => i.subject.ref === "#900");
    expect(stalled()).toBe(false);
    expect(stalled(1)).toBe(true);
  });

  it("prdUnplannedDays decides whether an unplanned PRD is stuck", () => {
    const fired = FIRING.prd_unplanned();
    const run = (days: number) =>
      DETECTORS.prd_unplanned(
        fired,
        resolveInsightPolicy({ thresholds: { prdUnplannedDays: days } }),
        NOW
      ).length;
    expect(run(DEFAULT_INSIGHT_THRESHOLDS.prdUnplannedDays)).toBeGreaterThan(0);
    expect(run(3650)).toBe(0);
  });

  it("unownedReadyMaxAgeDays decides whether ready work with no idle agent is raised", () => {
    const snap = FIRING.unowned_ready_work();
    const run = (days: number) =>
      DETECTORS.unowned_ready_work(
        { ...snap, agents: [] },
        resolveInsightPolicy({ thresholds: { unownedReadyMaxAgeDays: days } }),
        NOW
      ).length;
    expect(run(3650)).toBe(0);
    expect(run(0.0001)).toBe(1);
  });
});

describe("insight thresholds: scenarios where only the named threshold decides", () => {
  const raised = (
    type: (typeof INSIGHT_TYPES)[number],
    snap: ReturnType<typeof healthySnapshot>,
    thresholds: Partial<Record<InsightThresholdKey, number>>
  ) => DETECTORS[type](snap, resolveInsightPolicy({ thresholds }), NOW);

  it("budgetWarnFraction: a budget without its own warning fraction warns at the team's", () => {
    const snap = budgetSnapshot();
    expect(raised("budget_burn_risk", snap, {})).toHaveLength(1);
    expect(raised("budget_burn_risk", snap, { budgetWarnFraction: 0.9 })).toHaveLength(0);
  });

  it("claimAtRiskHorizonHours: a claim whose budget runs out inside the horizon is at risk", () => {
    const snap = claimSnapshot();
    expect(raised("claim_at_risk", snap, {}).length).toBeGreaterThan(0);
    expect(raised("claim_at_risk", snap, { claimAtRiskHorizonHours: 1 })).toHaveLength(0);
  });

  it("singlePointChainItems: a blocked chain of that many items held by one agent is a single point", () => {
    const snap = chainSnapshot();
    expect(raised("single_point_of_failure", snap, {}).length).toBe(1);
    expect(raised("single_point_of_failure", snap, { singlePointChainItems: 4 })).toHaveLength(0);
  });

  it("sprintBehindAtRisk: the tolerance for 'off track' sets the verdict the insight carries", () => {
    const snap = FIRING.sprint_off_track();
    const score = (atRisk: number) =>
      raised("sprint_off_track", snap, { sprintBehindAtRisk: atRisk })[0]?.score as number;
    expect(score(0.2)).toBeGreaterThan(score(0.99));
  });
});

describe("insights.thresholds in the team policy", () => {
  const base = defaultOpsPolicyDocument(NOW);
  const later = new Date(NOW.getTime() + 1000);

  it("merges a patch per key and drops an override with null", () => {
    const first = applyOpsPolicyPatch(
      base,
      OpsPolicyPatchSchema.parse({
        insights: { thresholds: { stalledItemDays: 1, prdUnplannedDays: 0.5 } },
      }),
      later
    );
    expect(first.insights.thresholds).toEqual({ stalledItemDays: 1, prdUnplannedDays: 0.5 });
    const second = applyOpsPolicyPatch(
      first,
      OpsPolicyPatchSchema.parse({
        insights: { thresholds: { stalledItemDays: null, reviewQueueHours: 4 } },
      }),
      later
    );
    expect(second.insights.thresholds).toEqual({ prdUnplannedDays: 0.5, reviewQueueHours: 4 });
    expect(second.updatedAt).toBe(later.toISOString());
  });

  it("refuses an unknown key, naming it, and a non-positive or out-of-bound value", () => {
    const unknown = OpsPolicyPatchSchema.safeParse({
      insights: { thresholds: { stalledDays: 1 } },
    });
    expect(unknown.success).toBe(false);
    expect(JSON.stringify(unknown.error?.issues)).toContain("stalledDays");
    expect(
      OpsPolicyPatchSchema.safeParse({ insights: { thresholds: { stalledItemDays: 0 } } }).success
    ).toBe(false);
    expect(
      OpsPolicyPatchSchema.safeParse({ insights: { thresholds: { budgetWarnFraction: 1.5 } } })
        .success
    ).toBe(false);
    expect(InsightThresholdOverridesSchema.safeParse({ wipLimit: 20_000 }).success).toBe(false);
  });

  it("an empty thresholds patch changes nothing", () => {
    expect(OpsPolicyPatchSchema.safeParse({ insights: { thresholds: {} } }).success).toBe(false);
  });

  it("the policy read shows the effective thresholds and which are overridden", () => {
    const document = applyOpsPolicyPatch(
      base,
      OpsPolicyPatchSchema.parse({ insights: { thresholds: { stalledItemDays: 1 } } }),
      later
    );
    const report = describePolicy({
      actionPolicy: { readOnly: false, deny: [] },
      reclaimEnabled: false,
      auditEnabled: false,
      opsPolicy: document,
    });
    expect(report.team.insightThresholds.overridden).toEqual(["stalledItemDays"]);
    expect(report.team.insightThresholds.effective.stalledItemDays).toBe(1);
    expect(report.team.insightThresholds.effective.prdUnplannedDays).toBe(
      DEFAULT_INSIGHT_THRESHOLDS.prdUnplannedDays
    );
    expect(describeInsightThresholds(undefined).overridden).toEqual([]);
  });
});
