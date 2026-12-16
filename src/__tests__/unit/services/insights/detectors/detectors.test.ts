import { describe, expect, it } from "vitest";
import type { ProjectSnapshot } from "../../../../../domain/insights/snapshot";
import {
  INSIGHT_TYPES,
  type Insight,
  InsightSchema,
  type InsightType,
} from "../../../../../domain/insights/types";
import { DEFAULT_STALE_POLICY } from "../../../../../domain/policy";
import { isAiSpendingTool } from "../../../../../infrastructure/tools/ai-spending-tools";
import { effectOf, effectOfCall } from "../../../../../infrastructure/tools/compound/shared/spec";
import { compoundSchemas, specTools } from "../../../../../infrastructure/tools/compound/tools";
import {
  DEFAULT_INSIGHT_POLICY,
  DETECTORS,
  resolveInsightPolicy,
  runDetectors,
} from "../../../../../services/insights/detectors";
import {
  agent,
  ago,
  closed,
  DAY,
  healthySnapshot,
  inFuture,
  item,
  MIN,
  NOW,
  pr,
  snapshot,
} from "../snapshotFixture";

function detect(
  snap: ProjectSnapshot,
  type: InsightType,
  policy = DEFAULT_INSIGHT_POLICY
): Insight[] {
  return DETECTORS[type](snap, policy, NOW);
}

/** The healthy project with extra / replaced collections. */
function withHealthy(extra: Partial<ProjectSnapshot>): ProjectSnapshot {
  const base = healthySnapshot();
  return { ...base, ...extra };
}

const sprintRef = { iterationId: "it2", title: "S2", startDate: "2026-03-02", durationDays: 14 };

/** A crafted snapshot that must make exactly this detector fire. */
const FIRING: Record<InsightType, () => ProjectSnapshot> = {
  milestone_at_risk: () =>
    withHealthy({
      milestones: [
        {
          number: 2,
          title: "v2",
          dueOn: inFuture(5 * DAY),
          state: "open",
          openIssues: 10,
          closedIssues: 2,
        },
      ],
    }),
  sprint_off_track: () =>
    withHealthy({
      iterations: [
        { id: "it2", title: "S2", startDate: "2026-03-02", durationDays: 14, done: false },
      ],
      items: [
        ...Array.from({ length: 9 }, (_, i) => item({ number: 300 + i, sprint: sprintRef })),
        closed(309, 1, 1, { sprint: sprintRef }),
      ],
    }),
  throughput_drop: () =>
    withHealthy({
      // 12 items closed in the three weeks before last week, none since
      items: Array.from({ length: 12 }, (_, i) => closed(400 + i, 9 + i)),
    }),
  cycle_time_outlier: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({ number: 410, status: "In Progress", createdAt: ago(20 * DAY), assignees: ["dave"] }),
      ],
    }),
  wip_overload: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        ...Array.from({ length: 6 }, (_, i) =>
          item({ number: 420 + i, status: "In Progress", assignees: ["bob"] })
        ),
      ],
    }),
  blocked_chain: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({ number: 100 }),
        item({ number: 101, blockedBy: [{ number: 100, state: "open" }] }),
        item({ number: 102, blockedBy: [{ number: 101, state: "open" }] }),
        item({ number: 103, blockedBy: [{ number: 100, state: "open" }] }),
      ],
    }),
  stalled_item: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({
          number: 430,
          status: "In Progress",
          assignees: ["carol"],
          updatedAt: ago(10 * DAY),
        }),
      ],
    }),
  unowned_ready_work: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({ number: 440, status: "Todo" }),
        item({ number: 441, status: "Todo" }),
      ],
      agents: [...healthySnapshot().agents, agent({ id: "a2", status: "idle", role: "engineer" })],
    }),
  dependency_cycle: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({ number: 200, blockedBy: [{ number: 201, state: "open" }] }),
        item({ number: 201, blockedBy: [{ number: 202, state: "open" }] }),
        item({ number: 202, blockedBy: [{ number: 200, state: "open" }] }),
      ],
    }),
  agent_stale: () =>
    withHealthy({
      agents: [
        agent({
          id: "a1",
          role: "engineer",
          status: "working",
          currentTaskId: "50",
          lastHeartbeat: ago(90 * MIN),
        }),
      ],
      items: healthySnapshot().items.map((i) =>
        i.number === 50 ? { ...i, heartbeat: ago(90 * MIN) } : i
      ),
    }),
  claim_without_progress: () =>
    withHealthy({
      pullRequests: [],
      items: healthySnapshot().items.map((i) =>
        i.number === 50 ? { ...i, claimedAt: ago(5 * 60 * MIN) } : i
      ),
    }),
  budget_burn_risk: () =>
    withHealthy({
      agents: [
        agent({
          id: "a1",
          currentTaskId: "50",
          lastHeartbeat: ago(5 * MIN),
          budget: { used: 850, total: 1000, warningFraction: 0.8, ownerId: "a1" },
        }),
      ],
    }),
  budget_exhausted: () =>
    withHealthy({
      agents: [
        agent({
          id: "a1",
          currentTaskId: "50",
          lastHeartbeat: ago(5 * MIN),
          budget: { used: 1000, total: 1000, ownerId: "a1" },
        }),
      ],
    }),
  agent_blocked: () =>
    withHealthy({
      agents: [
        agent({ id: "a1", status: "blocked", currentTaskId: "50", lastHeartbeat: ago(40 * MIN) }),
      ],
    }),
  review_queue_aging: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({
          number: 450,
          status: "Review",
          reviewState: "awaiting_review",
          updatedAt: ago(3 * DAY),
        }),
      ],
    }),
  review_pending: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({
          number: 451,
          status: "Review",
          reviewState: "awaiting_review",
          updatedAt: ago(2 * 60 * MIN),
        }),
      ],
    }),
  prd_unplanned: () =>
    withHealthy({
      prds: [
        {
          number: 90,
          title: "Checkout PRD",
          url: "https://github.com/o/r/issues/90",
          createdAt: ago(10 * DAY),
          subIssueCount: 0,
          referencingIssueCount: 0,
        },
      ],
    }),
  pr_ci_red: () =>
    withHealthy({
      pullRequests: [pr({ number: 8, ciState: "failure" })],
    }),
  pr_stale: () =>
    withHealthy({
      pullRequests: [
        pr({ number: 9, updatedAt: ago(10 * DAY), reviewDecision: "review_required" }),
      ],
    }),
  work_product_failing: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({
          number: 460,
          status: "Review",
          reviewState: "awaiting_review",
          claimedBy: "a1",
          updatedAt: ago(2 * 60 * MIN),
        }),
      ],
      pullRequests: [pr({ number: 11, ciState: "failure", linkedIssueNumbers: [460] })],
    }),
  rejection_loop: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({ number: 470, rejectionCount: 3, assignees: ["erin"] }),
      ],
    }),
  rate_limit_pressure: () =>
    withHealthy({
      meta: { ...healthySnapshot().meta, rateLimitRemaining: 300, rateLimitLimit: 5000 },
    }),
  registry_drift: () =>
    withHealthy({
      platform: {
        unpaidDebitCount: 0,
        claimDrift: {
          registryClaims: [
            { agentId: "a1", taskId: "50" },
            { agentId: "a3", taskId: "77" },
          ],
          boardClaims: [{ number: 50, claimedBy: "a1" }],
        },
      },
    }),
  pr_merged_unsettled: () =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({ number: 460, status: "In Review", agentStatus: "review", claimedBy: "a1" }),
      ],
      pullRequests: [
        pr({
          number: 461,
          state: "merged",
          linkedIssueNumbers: [460],
          updatedAt: ago(3 * 60 * MIN),
        }),
      ],
      agents: [
        ...healthySnapshot().agents,
        agent({ id: "rev1", role: "reviewer", status: "idle" }),
      ],
    }),
  unpaid_debit_pending: () =>
    withHealthy({ platform: { ...healthySnapshot().platform, unpaidDebitCount: 3 } }),
};

describe("detectors", () => {
  it("has a firing scenario for every insight type", () => {
    expect(Object.keys(FIRING).sort()).toEqual([...INSIGHT_TYPES].sort());
  });

  it("stays silent on a healthy project (no false alarms)", () => {
    const { insights, failures } = runDetectors(healthySnapshot(), DEFAULT_INSIGHT_POLICY, NOW);
    expect(failures).toEqual([]);
    expect(insights.map((i) => `${i.type}:${i.subject.ref}`)).toEqual([]);
  });

  describe.each(INSIGHT_TYPES)("%s", (type) => {
    it("fires on a crafted snapshot with valid evidence and ready next actions", () => {
      const found = detect(FIRING[type](), type);
      expect(found.length).toBeGreaterThanOrEqual(1);
      for (const insight of found) {
        expect(InsightSchema.safeParse(insight).success).toBe(true);
        expect(insight.type).toBe(type);
        expect(insight.evidence.length).toBeGreaterThanOrEqual(1);
        expect(insight.next.length).toBeGreaterThanOrEqual(1);
        // Recommend-only: every call is something an agent can send as-is.
        for (const call of insight.next) {
          const schema = compoundSchemas[call.tool as keyof typeof compoundSchemas];
          expect(schema, `unknown tool ${call.tool}`).toBeDefined();
          const parsed = schema.safeParse(call.args);
          expect(
            parsed.success,
            `${call.tool} ${JSON.stringify(call.args)}: ${parsed.success ? "" : parsed.error.message}`
          ).toBe(true);
          // The advertised effect is the one discover_tools publishes for the target
          // action (a dryRun preview is a read), so an agent never sees two answers.
          const spec = specTools.find((t) => t.name === call.tool);
          const action = (call.args as { action?: string }).action;
          if (spec && action !== undefined) {
            const declared = effectOf(spec, action);
            expect(declared, `${call.tool}.${action} is not a spec action`).toBeDefined();
            expect(
              call.effect,
              `${call.tool}.${action} advertised as ${call.effect} but declared ${declared}`
            ).toBe(effectOfCall(declared ?? "write", call.args));
          }
        }
      }
    });
  });

  it("a next action that spends AI tokens says so, so it is never mistaken for a free read", () => {
    for (const type of INSIGHT_TYPES) {
      for (const insight of detect(FIRING[type](), type)) {
        for (const call of insight.next) {
          if (isAiSpendingTool(call.tool)) {
            expect(call.reason, `${type}: ${call.tool} next action`).toMatch(/AI tokens/i);
          }
        }
      }
    }
    const prd = detect(FIRING.prd_unplanned(), "prd_unplanned")[0];
    expect(prd?.next[0]).toMatchObject({ tool: "ai_generate", effect: "read" });
  });

  it("a long-neglected item outranks a fresh one instead of tying on a flat urgency", () => {
    const days = DEFAULT_INSIGHT_POLICY.thresholds.stalledItemDays;
    const scoreAfter = (idle: number) =>
      detect(
        withHealthy({
          items: [
            ...healthySnapshot().items,
            item({
              number: 430,
              status: "In Progress",
              assignees: ["carol"],
              updatedAt: ago(idle * DAY),
            }),
          ],
        }),
        "stalled_item"
      ).find((i) => i.subject.ref.endsWith("#430"))?.score;
    const fresh = scoreAfter(days * 1.2);
    const neglected = scoreAfter(days * 3);
    expect(fresh).toBeDefined();
    expect(neglected).toBeGreaterThan(fresh ?? 0);
  });

  it("insight ids are stable across runs and independent of time", () => {
    const first = detect(FIRING.agent_stale(), "agent_stale")[0];
    const later = DETECTORS.agent_stale(
      FIRING.agent_stale(),
      DEFAULT_INSIGHT_POLICY,
      new Date(NOW.getTime() + 10 * MIN)
    );
    expect(later[0]?.id).toBe(first?.id);
    expect(first?.id).toBe("agent_stale:project:pvt_1");
  });

  describe("milestone_at_risk", () => {
    it("forecasts the breach date from recent throughput", () => {
      // 14 closed in the last 14 days (1/day), 20 open, due in 10 days -> finishes in 20 days.
      const snap = withHealthy({
        milestones: [
          {
            number: 3,
            title: "v3",
            dueOn: inFuture(10 * DAY),
            state: "open",
            openIssues: 20,
            closedIssues: 14,
          },
        ],
        items: Array.from({ length: 14 }, (_, i) => closed(500 + i, i, 2, { milestoneNumber: 3 })),
      });
      const [insight] = detect(snap, "milestone_at_risk");
      expect(insight?.forecast?.breachAt).toBe(new Date(NOW.getTime() + 20 * DAY).toISOString());
      expect(insight?.headline).toMatch(/will miss 2026-03-20 by ~10d/);
      expect(insight?.severity).not.toBe("low");
    });

    it("is silent when throughput finishes the milestone before the due date", () => {
      const snap = withHealthy({
        milestones: [
          {
            number: 3,
            title: "v3",
            dueOn: inFuture(30 * DAY),
            state: "open",
            openIssues: 5,
            closedIssues: 14,
          },
        ],
        items: Array.from({ length: 14 }, (_, i) => closed(500 + i, i, 2, { milestoneNumber: 3 })),
      });
      expect(detect(snap, "milestone_at_risk")).toEqual([]);
    });

    it("reports an overdue milestone as critical-urgency", () => {
      const snap = withHealthy({
        milestones: [
          {
            number: 4,
            title: "v4",
            dueOn: ago(3 * DAY),
            state: "open",
            openIssues: 15,
            closedIssues: 1,
          },
        ],
      });
      const [insight] = detect(snap, "milestone_at_risk");
      expect(insight?.headline).toMatch(/3d overdue/);
      expect(insight?.evidence.some((e) => e.metric === "slip_days" && e.value === 3)).toBe(true);
    });
  });

  describe("agent_stale", () => {
    const silent = (role: string) =>
      withHealthy({
        agents: [
          agent({
            id: "a1",
            role,
            status: "working",
            currentTaskId: "50",
            lastHeartbeat: ago(90 * MIN),
          }),
        ],
        items: healthySnapshot().items.map((i) =>
          i.number === 50 ? { ...i, heartbeat: ago(90 * MIN) } : i
        ),
      });

    it("honours the per-role threshold override", () => {
      const policy = resolveInsightPolicy({
        stale: { ...DEFAULT_STALE_POLICY, perRole: { reviewer: 120 } },
      });
      expect(detect(silent("reviewer"), "agent_stale", policy)).toEqual([]);
      expect(detect(silent("engineer"), "agent_stale", policy)).toHaveLength(1);
    });

    it("uses the item's own heartbeat when the registry copy is old", () => {
      const snap = withHealthy({
        agents: [
          agent({
            id: "a1",
            role: "engineer",
            status: "working",
            currentTaskId: "50",
            lastHeartbeat: ago(90 * MIN),
          }),
        ],
        // healthy item heartbeat is 5 minutes old
      });
      expect(detect(snap, "agent_stale")).toEqual([]);
    });

    it("does not call a registry-less snapshot stale (agents list is empty because the read failed)", () => {
      const snap = withHealthy({
        agents: [agent({ id: "a1", status: "working", lastHeartbeat: ago(999 * MIN) })],
        platform: { ...healthySnapshot().platform, registryError: "boom" },
      });
      expect(detect(snap, "agent_stale")).toEqual([]);
    });
  });

  describe("budgets", () => {
    it("reports one insight per budget owner however many subagents share it", () => {
      const shared = { used: 1000, total: 1000, ownerId: "root" };
      const snap = withHealthy({
        agents: [
          agent({ id: "root", budget: shared }),
          agent({ id: "child1", parentId: "root", budget: shared }),
          agent({ id: "child2", parentId: "root", budget: shared }),
        ],
      });
      const found = detect(snap, "budget_exhausted");
      expect(found.map((i) => i.subject.ref)).toEqual(["root"]);
      expect(found[0]?.severity).toBe("critical");
    });

    it("distinguishes burning from exhausted", () => {
      expect(detect(FIRING.budget_burn_risk(), "budget_exhausted")).toEqual([]);
      expect(detect(FIRING.budget_exhausted(), "budget_burn_risk")).toEqual([]);
    });
  });

  describe("work_product_failing vs pr_ci_red", () => {
    it("reports a red PR behind submitted work once, as a failing work product", () => {
      const snap = FIRING.work_product_failing();
      expect(detect(snap, "work_product_failing")).toHaveLength(1);
      expect(detect(snap, "pr_ci_red")).toEqual([]);
    });
  });

  describe("blocked_chain", () => {
    it("collapses a chain into one insight on the root blocker", () => {
      const found = detect(FIRING.blocked_chain(), "blocked_chain");
      expect(found).toHaveLength(1);
      expect(found[0]?.subject.ref).toBe("#100");
      expect(found[0]?.relatedSubjects.map((s) => s.ref).sort()).toEqual(["#101", "#102", "#103"]);
      expect(found[0]?.headline).toBe("#100 blocks 3 open items");
    });

    it("ignores blockers that are already closed", () => {
      const snap = withHealthy({
        items: [
          ...healthySnapshot().items,
          item({ number: 600, blockedBy: [{ number: 599, state: "closed" }] }),
        ],
      });
      expect(detect(snap, "blocked_chain")).toEqual([]);
    });
  });

  describe("dependency_cycle", () => {
    it("reports one insight for the whole cycle on its lowest-numbered member", () => {
      const found = detect(FIRING.dependency_cycle(), "dependency_cycle");
      expect(found).toHaveLength(1);
      expect(found[0]?.subject.ref).toBe("#200");
      expect(found[0]?.relatedSubjects.map((s) => s.ref).sort()).toEqual(["#201", "#202"]);
    });

    it("does not mistake a diamond (no cycle) for a cycle", () => {
      const snap = withHealthy({
        items: [
          ...healthySnapshot().items,
          item({ number: 700 }),
          item({ number: 701, blockedBy: [{ number: 700, state: "open" }] }),
          item({ number: 702, blockedBy: [{ number: 700, state: "open" }] }),
          item({
            number: 703,
            blockedBy: [
              { number: 701, state: "open" },
              { number: 702, state: "open" },
            ],
          }),
        ],
      });
      expect(detect(snap, "dependency_cycle")).toEqual([]);
    });
  });

  describe("registry_drift", () => {
    it("names both sides of a claim the board and registry disagree about", () => {
      const found = detect(FIRING.registry_drift(), "registry_drift");
      expect(found).toHaveLength(1);
      expect(found[0]?.evidence).toEqual(
        expect.arrayContaining([
          { metric: "registry_holder", value: "a3" },
          { metric: "board_holder", value: "none" },
        ])
      );
    });

    it("says so when the registry could not be read instead of reporting an empty fleet as healthy", () => {
      const snap = withHealthy({
        agents: [],
        platform: { ...healthySnapshot().platform, registryError: "403 contents" },
      });
      const found = detect(snap, "registry_drift");
      expect(found).toHaveLength(1);
      expect(found[0]?.headline).toMatch(/registry unreadable/i);
    });
  });

  describe("bounded output", () => {
    it("caps per-item insights at maxInsightsPerType, worst first", () => {
      const prs = Array.from({ length: 30 }, (_, i) =>
        pr({ number: 800 + i, ciState: "failure", updatedAt: ago((i + 1) * 60 * MIN) })
      );
      const found = detect(snapshot({ pullRequests: prs }), "pr_ci_red");
      expect(found).toHaveLength(DEFAULT_INSIGHT_POLICY.thresholds.maxInsightsPerType);
      expect(found[0]?.subject.ref).toBe("#829"); // oldest first
    });
  });

  it("a throwing detector costs only itself and is reported", () => {
    const broken = { ...healthySnapshot(), items: null } as unknown as ProjectSnapshot;
    const run = runDetectors(broken, DEFAULT_INSIGHT_POLICY, NOW);
    expect(run.failures.length).toBeGreaterThan(0);
    expect(run.failures[0]?.error).toBeTruthy();
  });
});

/**
 * An insight that only sends the reader off to inspect leaves the problem standing. For
 * every type: the call that resolves it, or an explicit marker that resolving needs a human
 * decision (descope, change code, wait) that no tool call can make.
 */
const HUMAN_DECISION = "human_decision" as const;
const RESOLVING_CALL: Record<InsightType, readonly string[] | typeof HUMAN_DECISION> = {
  milestone_at_risk: HUMAN_DECISION, // re-baseline the date or cut scope: a call can record it, not decide it
  sprint_off_track: HUMAN_DECISION,
  throughput_drop: HUMAN_DECISION,
  cycle_time_outlier: HUMAN_DECISION,
  wip_overload: ["agent_work.release_task"],
  blocked_chain: HUMAN_DECISION,
  stalled_item: ["manage_issues.create_comment"],
  unowned_ready_work: ["agent_manage.smart_assign"],
  prd_unplanned: ["ai_generate.generate_tasks"],
  dependency_cycle: ["manage_issues.remove_blocker"],
  agent_stale: ["agent_manage.reclaim_stale"],
  claim_without_progress: ["agent_work.release_task"],
  budget_burn_risk: ["agent_manage.set_budget"],
  budget_exhausted: ["agent_manage.set_budget"],
  agent_blocked: HUMAN_DECISION,
  review_pending: ["agent_work.checkout_task"],
  review_queue_aging: ["agent_work.checkout_task"],
  pr_ci_red: HUMAN_DECISION,
  pr_stale: HUMAN_DECISION,
  pr_merged_unsettled: ["agent_work.approve_task"],
  work_product_failing: HUMAN_DECISION,
  rejection_loop: ["agent_manage.decompose_task"],
  rate_limit_pressure: HUMAN_DECISION,
  registry_drift: ["agent_manage.release_claim", "agent_work.release_task"],
  unpaid_debit_pending: ["agent_work.checkout_task"],
};

/** Scenarios that differ from the generic firing one because the resolving call depends on them. */
const RESOLVING_SCENARIO: Partial<Record<InsightType, () => ProjectSnapshot>> = {
  review_pending: () => {
    const base = FIRING.review_pending();
    return {
      ...base,
      agents: [...base.agents, agent({ id: "rev1", role: "reviewer", status: "idle" })],
    };
  },
  review_queue_aging: () => {
    const base = FIRING.review_queue_aging();
    return {
      ...base,
      agents: [...base.agents, agent({ id: "rev1", role: "reviewer", status: "idle" })],
    };
  },
  wip_overload: () =>
    withHealthy({
      agents: [agent({ id: "a9", status: "working", lastHeartbeat: ago(5 * MIN) })],
      items: Array.from({ length: 6 }, (_, i) =>
        item({
          number: 520 + i,
          status: "In Progress",
          claimedBy: "a9",
          claimedAt: ago((10 - i) * MIN),
        })
      ),
    }),
  registry_drift: () =>
    withHealthy({
      platform: {
        ...healthySnapshot().platform,
        claimDrift: { registryClaims: [], boardClaims: [{ number: 51, claimedBy: "ghost" }] },
      },
    }),
  unpaid_debit_pending: () =>
    withHealthy({
      platform: {
        ...healthySnapshot().platform,
        unpaidDebitCount: 2,
        unpaidDebits: [{ agentId: "sub1", budgetOwnerId: "a1", tokens: 900 }],
      },
    }),
};

describe("every insight names the call that resolves it", () => {
  it("has an entry for every insight type", () => {
    expect(Object.keys(RESOLVING_CALL).sort()).toEqual([...INSIGHT_TYPES].sort());
  });

  describe.each(INSIGHT_TYPES)("%s", (type) => {
    it("offers its resolving call (or is marked as a human decision)", () => {
      const resolving = RESOLVING_CALL[type];
      const found = detect((RESOLVING_SCENARIO[type] ?? FIRING[type])(), type);
      expect(found.length).toBeGreaterThanOrEqual(1);
      if (resolving === HUMAN_DECISION) return;
      for (const insight of found) {
        const offered = insight.next.map(
          (n) => `${n.tool}.${(n.args as { action?: string }).action}`
        );
        expect(
          offered.some((o) => resolving.includes(o)),
          `${type} offers ${offered.join(", ")} but none of ${resolving.join(" | ")}`
        ).toBe(true);
      }
    });
  });

  it("wip_overload takes work off an agent by releasing a claim, never by rebalancing onto idle agents", () => {
    const [insight] = detect(
      RESOLVING_SCENARIO.wip_overload?.() as ProjectSnapshot,
      "wip_overload"
    );
    const actions = (insight?.next ?? []).map((n) => (n.args as { action: string }).action);
    expect(actions).toEqual(["get_my_state", "release_task"]);
    const release = insight?.next.find(
      (n) => (n.args as { action: string }).action === "release_task"
    );
    // the most recently claimed item (#525) is the cheapest to hand back
    expect(release?.args).toMatchObject({ agentId: "a9", taskId: "525" });
    expect(release?.effect).toBe("write");
  });

  it("wip_overload on a human assignee lists their issues by login", () => {
    const [insight] = detect(FIRING.wip_overload(), "wip_overload");
    expect(insight?.next[0]?.args).toMatchObject({ action: "list", assignee: "bob" });
  });

  it("unowned_ready_work offers a real assignment when agents are idle, and a worker when none is", () => {
    const [idle] = detect(FIRING.unowned_ready_work(), "unowned_ready_work");
    expect(idle?.next.map((n) => [n.args, n.effect])).toEqual([
      [{ action: "smart_assign", projectId: "PVT_1", dryRun: true }, "read"],
      [{ action: "smart_assign", projectId: "PVT_1" }, "write"],
    ]);
    const none = withHealthy({
      items: [
        ...healthySnapshot().items,
        item({ number: 440, status: "Todo", createdAt: ago(9 * DAY) }),
      ],
      agents: [],
    });
    const [stuck] = detect(none, "unowned_ready_work");
    expect(stuck?.next[0]?.args).toMatchObject({ action: "register" });
  });

  it("unpaid_debit_pending names the budget owner and the checkout that settles it", () => {
    const [insight] = detect(
      RESOLVING_SCENARIO.unpaid_debit_pending?.() as ProjectSnapshot,
      "unpaid_debit_pending"
    );
    expect(insight?.headline).toContain("a1");
    const settle = insight?.next.find(
      (n) => (n.args as { action: string }).action === "checkout_task"
    );
    expect(settle?.args).toMatchObject({ agentId: "sub1" });
  });

  it("unowned_ready_work counts the tasks of an epic, not the epic itself", () => {
    const [insight] = detect(
      withHealthy({
        items: [
          ...healthySnapshot().items,
          item({ number: 500, status: "Todo", issueType: "Epic" }),
          item({ number: 501, status: "Todo", parentNumber: 500 }),
          item({ number: 502, status: "Todo", parentNumber: 500 }),
        ],
        agents: [
          ...healthySnapshot().agents,
          agent({ id: "a2", status: "idle", role: "engineer" }),
        ],
      }),
      "unowned_ready_work"
    );
    expect(insight?.evidence.find((e) => e.metric === "unowned_ready_items")?.value).toBe(2);
  });
});

describe("review wait is measured from the hand-over, not from the last comment", () => {
  const waiting = (over: Partial<Parameters<typeof item>[0]>) =>
    withHealthy({
      items: [
        ...healthySnapshot().items,
        item({
          number: 460,
          status: "Review",
          reviewState: "awaiting_review",
          updatedAt: ago(DAY / 24),
          ...over,
        }),
      ],
      agents: [agent({ id: "rev1", role: "reviewer", status: "idle" })],
    });

  it("a fresh comment does not hide work that was submitted days ago", () => {
    const aged = detect(waiting({ reviewRequestedAt: ago(3 * DAY) }), "review_queue_aging");
    expect(aged).toHaveLength(1);
    // Without a recorded hand-over the last update is the only clock, and it was an hour ago.
    expect(detect(waiting({}), "review_queue_aging")).toEqual([]);
  });
});

describe("headlines from a capped closed history are flagged as lower bounds", () => {
  it("throughput_drop says so when items were capped", () => {
    const base = FIRING.throughput_drop();
    const capped = {
      ...base,
      meta: { ...base.meta, truncation: { ...base.meta.truncation, items: true } },
    };
    expect(detect(base, "throughput_drop")[0]?.headline).not.toMatch(/lower bound/);
    expect(detect(capped, "throughput_drop")[0]?.headline).toMatch(/lower bound/);
  });
});
