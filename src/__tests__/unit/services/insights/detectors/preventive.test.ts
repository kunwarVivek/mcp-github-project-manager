import { describe, expect, it } from "vitest";
import type { ProjectSnapshot } from "../../../../../domain/insights/snapshot";
import { emptyInsightState } from "../../../../../domain/insights/state";
import type {
  Insight,
  InsightStateDocument,
  InsightType,
} from "../../../../../domain/insights/types";
import {
  DEFAULT_INSIGHT_POLICY,
  DETECTORS,
  resolveInsightPolicy,
} from "../../../../../services/insights/detectors";
import {
  InsightService,
  type InsightStatePort,
} from "../../../../../services/insights/InsightService";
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
  snapshot,
} from "../snapshotFixture";

function detect(snap: ProjectSnapshot, type: InsightType, now = NOW): Insight[] {
  return DETECTORS[type](snap, DEFAULT_INSIGHT_POLICY, now);
}

function withHealthy(extra: Partial<ProjectSnapshot>): ProjectSnapshot {
  return { ...healthySnapshot(), ...extra };
}

/** The healthy project with agent a1 silent for `minutes` (its role limit is 30). */
function silentFor(minutes: number): ProjectSnapshot {
  return withHealthy({
    agents: [
      agent({
        id: "a1",
        role: "engineer",
        status: "working",
        currentTaskId: "50",
        lastHeartbeat: ago(minutes * MIN),
      }),
    ],
    items: healthySnapshot().items.map((i) =>
      i.number === 50 ? { ...i, heartbeat: ago(minutes * MIN) } : i
    ),
  });
}

/** The healthy project with one item awaiting review for `hours`. */
function reviewWaiting(hours: number): ProjectSnapshot {
  return withHealthy({
    items: [
      ...healthySnapshot().items,
      item({
        number: 480,
        status: "Review",
        reviewState: "awaiting_review",
        updatedAt: ago(hours * 60 * MIN),
      }),
    ],
  });
}

describe("preventive insights fire before their reactive twins", () => {
  it("agent_stale_soon warns at 70% of the stale limit; agent_stale takes over past it", () => {
    expect(detect(silentFor(15), "agent_stale_soon")).toEqual([]);

    const [soon] = detect(silentFor(25), "agent_stale_soon");
    expect(detect(silentFor(25), "agent_stale")).toEqual([]);
    expect(soon?.subject).toMatchObject({ kind: "agent", ref: "a1" });
    expect(soon?.roles).toEqual(["worker", "em", "orchestrator"]);
    expect(soon?.agentIds).toEqual(["a1"]);
    // heartbeat 25m ago, limit 30m: breach 5 minutes from now
    expect(soon?.forecast?.breachAt).toBe(new Date(NOW.getTime() + 5 * MIN).toISOString());
    expect(soon?.evidence[0]).toMatchObject({ metric: "silent_minutes", value: 25, threshold: 21 });
    expect(soon?.next.map((n) => (n.args as { action: string }).action)).toEqual(["get_my_state"]);

    expect(detect(silentFor(40), "agent_stale_soon")).toEqual([]);
    expect(detect(silentFor(40), "agent_stale")).toHaveLength(1);
  });

  it("agent_stale_soon honours the per-role limit", () => {
    const policy = resolveInsightPolicy({
      stale: { defaultMinutes: 30, perRole: { engineer: 120 } },
    });
    expect(DETECTORS.agent_stale_soon(silentFor(25), policy, NOW)).toEqual([]);
    expect(DETECTORS.agent_stale_soon(silentFor(90), policy, NOW)).toHaveLength(1);
  });

  it("review_sla_forecast warns from 75% of the SLA; review_queue_aging takes over past it", () => {
    expect(detect(reviewWaiting(10), "review_sla_forecast")).toEqual([]);

    const [forecast] = detect(reviewWaiting(20), "review_sla_forecast");
    expect(detect(reviewWaiting(20), "review_queue_aging")).toEqual([]);
    expect(forecast?.roles).toEqual(["reviewer", "em", "orchestrator"]);
    expect(forecast?.forecast?.breachAt).toBe(new Date(NOW.getTime() + 4 * 60 * MIN).toISOString());
    expect(forecast?.evidence.find((e) => e.metric === "hours_to_breach")?.value).toBe(4);

    expect(detect(reviewWaiting(30), "review_sla_forecast")).toEqual([]);
    expect(detect(reviewWaiting(30), "review_queue_aging")).toHaveLength(1);
  });

  it("review_sla_forecast measures from the hand-over, not the last comment", () => {
    const snap = withHealthy({
      items: [
        ...healthySnapshot().items,
        item({
          number: 481,
          status: "Review",
          reviewState: "awaiting_review",
          updatedAt: ago(30 * MIN),
          reviewRequestedAt: ago(20 * 60 * MIN),
        }),
      ],
    });
    expect(detect(snap, "review_sla_forecast")).toHaveLength(1);
  });

  describe("claim_at_risk", () => {
    const withBudget = (used: number, registeredHoursAgo: number, extra = {}) =>
      withHealthy({
        agents: [
          agent({
            id: "a1",
            role: "engineer",
            status: "working",
            currentTaskId: "50",
            lastHeartbeat: ago(5 * MIN),
            registeredAt: ago(registeredHoursAgo * 60 * MIN),
            budget: { used, total: 1000, ownerId: "a1", ...extra },
          }),
        ],
      });

    it("fires when the holder is about to go stale, naming the claim", () => {
      const [risk] = detect(silentFor(25), "claim_at_risk");
      expect(risk?.subject.ref).toBe("#50");
      expect(risk?.roles).toEqual(["orchestrator", "em"]);
      expect(risk?.evidence[0]).toMatchObject({ metric: "holder_silent_minutes", value: 25 });
      expect(detect(silentFor(40), "claim_at_risk")).toEqual([]);
    });

    it("fires when the budget is projected to run out inside the horizon, before the reactive twin", () => {
      // 600 tokens in 1h: the remaining 400 last 40 more minutes
      const [risk] = detect(withBudget(600, 1), "claim_at_risk");
      expect(risk?.evidence[0]).toMatchObject({ metric: "budget_runs_out_in_hours", value: 0.7 });
      expect(risk?.forecast?.breachAt).toBe(new Date(NOW.getTime() + 40 * MIN).toISOString());
      expect(detect(withBudget(600, 1), "budget_exhausted")).toEqual([]);
    });

    it("stays silent when the budget outlasts the horizon, is spent (reactive twin), or has no hard stop", () => {
      // 10 tokens in 10 days: ~990 days of budget left
      expect(detect(withBudget(10, 240), "claim_at_risk")).toEqual([]);
      expect(detect(withBudget(1000, 1), "claim_at_risk")).toEqual([]);
      expect(detect(withBudget(600, 1, { hardStop: false }), "claim_at_risk")).toEqual([]);
    });
  });
});

describe("release_unlikely", () => {
  const milestone = (open: number) => ({
    number: 2,
    title: "v2",
    dueOn: inFuture(10 * DAY),
    state: "open" as const,
    openIssues: open,
    closedIssues: 14,
  });
  const closes = (n: number) =>
    Array.from({ length: n }, (_, i) => closed(500 + i, i, 2, { milestoneNumber: 2 }));
  const chain = [
    item({ number: 600, milestoneNumber: 2 }),
    item({ number: 601, milestoneNumber: 2, blockedBy: [{ number: 600, state: "open" }] }),
    item({ number: 602, milestoneNumber: 2, blockedBy: [{ number: 600, state: "open" }] }),
  ];
  const scenario = (items: ProjectSnapshot["items"], open = 20) =>
    withHealthy({ milestones: [milestone(open)], items: [...healthySnapshot().items, ...items] });

  it("rolls the slip and the blocked chain into one exec insight carrying the decision", () => {
    const [insight] = detect(scenario([...closes(14), ...chain]), "release_unlikely");
    expect(insight?.roles).toEqual(["exec", "pm"]);
    expect(insight?.subject).toMatchObject({ kind: "milestone", ref: "2" });
    expect(insight?.evidence.map((e) => e.metric)).toEqual(["slip_days", "blocked_open_items"]);
    expect(insight?.forecast?.breachAt).toBe(inFuture(10 * DAY));
    expect(insight?.decision?.question).toMatch(/cut scope, move the date, or add capacity/i);
    expect(insight?.decision?.options.map((o) => o.label)).toEqual([
      "Cut scope",
      "Move the date",
      "Add capacity",
    ]);
    expect(insight?.decision?.owner).toEqual({ role: "exec" });
    // decide by half-way to the due date: the slip is certain after that
    expect(insight?.decision?.decideBy).toBe(inFuture(5 * DAY));
    const move = insight?.decision?.options.find((o) => o.label === "Move the date")?.next;
    expect(move).toMatchObject({ tool: "manage_milestones", effect: "write" });
  });

  it("fires BEFORE throughput proves the slip when a blocked chain and an ending budget combine", () => {
    // 20 closed in the window and 3 left: milestone_at_risk is silent (finishes in 3 days)
    const snap = withHealthy({
      milestones: [milestone(3)],
      items: [...healthySnapshot().items, ...closes(14), ...chain],
      agents: [
        agent({
          id: "a1",
          role: "engineer",
          currentTaskId: "600",
          lastHeartbeat: ago(5 * MIN),
          registeredAt: ago(60 * MIN),
          budget: { used: 1000, total: 1000, ownerId: "a1" },
        }),
      ],
    });
    snap.items = snap.items.map((i) => (i.number === 600 ? { ...i, claimedBy: "a1" } : i));
    expect(detect(snap, "milestone_at_risk")).toEqual([]);
    const [insight] = detect(snap, "release_unlikely");
    expect(insight?.evidence.map((e) => e.metric)).toEqual([
      "blocked_open_items",
      "budget_agents_ending_before_due",
    ]);
    expect(insight?.agentIds).toEqual(["a1"]);
    // the first budget end (now) is sooner than half-way to due
    expect(insight?.decision?.decideBy).toBe(NOW.toISOString());
  });

  it("is silent on a single risk (that is milestone_at_risk's finding) and resolves when the chain clears", () => {
    const slipOnly = scenario(closes(14));
    expect(detect(slipOnly, "milestone_at_risk")).toHaveLength(1);
    expect(detect(slipOnly, "release_unlikely")).toEqual([]);

    expect(detect(scenario([...closes(14), ...chain]), "release_unlikely")).toHaveLength(1);
    const cleared = chain.map((i) =>
      i.number === 600 ? { ...i, state: "closed" as const, closedAt: ago(DAY) } : i
    );
    const resolved = scenario([...closes(14), ...cleared.map((i) => ({ ...i, blockedBy: [] }))]);
    expect(detect(resolved, "release_unlikely")).toEqual([]);
  });
});

describe("scope_creep", () => {
  const sprint = { iterationId: "it2", title: "S2", startDate: "2026-03-02", durationDays: 14 };
  const iteration = {
    id: "it2",
    title: "S2",
    startDate: "2026-03-02",
    durationDays: 14,
    done: false,
  };
  const planned = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      item({ number: 300 + i, sprint, createdAt: ago(10 * DAY) })
    );
  const added = (n: number) =>
    Array.from({ length: n }, (_, i) => item({ number: 400 + i, sprint, createdAt: ago(2 * DAY) }));
  const run = (items: ProjectSnapshot["items"]) =>
    detect(withHealthy({ iterations: [iteration], items }), "scope_creep");

  it("fires on growth past the threshold, for pm and exec, with a pm decision", () => {
    const [insight] = run([...planned(4), ...added(4)]);
    expect(insight?.roles).toEqual(["pm", "exec"]);
    expect(insight?.subject).toMatchObject({ kind: "sprint", ref: "it2" });
    expect(insight?.evidence[0]).toMatchObject({
      metric: "added_share",
      value: 0.5,
      threshold: 0.25,
    });
    expect(insight?.decision?.owner).toEqual({ role: "pm" });
    const cut = insight?.decision?.options[0]?.next;
    expect(cut?.args).toMatchObject({
      action: "remove_issues",
      sprintId: "it2",
      issueIds: expect.arrayContaining(["400", "403"]),
    });
  });

  it("ignores small growth and resolves once the added items leave the sprint", () => {
    expect(run([...planned(20), ...added(3)])).toEqual([]); // 13%: under the threshold
    expect(run([...planned(4), ...added(2)])).toEqual([]); // under the minimum count
    expect(run([...planned(4), ...added(4)])).toHaveLength(1);
    expect(run(planned(4))).toEqual([]);
  });
});

describe("single_point_of_failure", () => {
  const milestone = {
    number: 2,
    title: "v2",
    dueOn: inFuture(30 * DAY),
    state: "open" as const,
    openIssues: 6,
    closedIssues: 0,
  };
  const heldBy = (login: string, n: number, first = 610) =>
    Array.from({ length: n }, (_, i) =>
      item({ number: first + i, milestoneNumber: 2, assignees: [login] })
    );
  const run = (items: ProjectSnapshot["items"], agents = healthySnapshot().agents) =>
    detect(
      withHealthy({
        milestones: [milestone],
        items: [...healthySnapshot().items, ...items],
        agents,
      }),
      "single_point_of_failure"
    );

  it("fires above 60% concentration for em and pm, and resolves when spread", () => {
    const [insight] = run([...heldBy("alice", 5), item({ number: 700, milestoneNumber: 2 })]);
    expect(insight?.roles).toEqual(["em", "pm"]);
    expect(insight?.headline).toMatch(/alice holds 5 of 6 open items/);
    expect(insight?.evidence[0]).toMatchObject({ metric: "holder_share", threshold: 0.6 });
    // a person, not an agent: the call lists what they hold
    expect(insight?.next.some((n) => (n.args as { assignee?: string }).assignee === "alice")).toBe(
      true
    );

    const spread = [...heldBy("alice", 3), ...heldBy("bob", 3, 620)];
    expect(run(spread)).toEqual([]);
  });

  it("offers to spread work over the other idle agents when the holder is an agent", () => {
    const agents = [
      ...healthySnapshot().agents,
      agent({ id: "a2", role: "engineer", status: "idle", lastHeartbeat: ago(2 * MIN) }),
    ];
    const items = Array.from({ length: 5 }, (_, i) =>
      item({ number: 610 + i, milestoneNumber: 2, claimedBy: "a1" })
    );
    const [insight] = run([...items, item({ number: 700, milestoneNumber: 2 })], agents);
    expect(insight?.agentIds).toEqual(["a1"]);
    const assign = insight?.next.find((n) => n.effect === "write");
    expect(assign?.args).toMatchObject({ action: "smart_assign", agentIds: ["a2"] });
  });

  it("flags the sole holder of a blocked chain even when its overall share is small", () => {
    const items = [
      item({ number: 630, milestoneNumber: 2, assignees: ["carol"] }),
      item({ number: 631, milestoneNumber: 2, blockedBy: [{ number: 630, state: "open" }] }),
      item({ number: 632, milestoneNumber: 2, blockedBy: [{ number: 631, state: "open" }] }),
      ...heldBy("dave", 1, 640),
      ...heldBy("erin", 1, 650),
      ...heldBy("frank", 1, 660),
    ];
    const [insight] = run(items);
    expect(insight?.headline).toMatch(/carol alone holds #630/);
    expect(insight?.evidence[0]).toMatchObject({ metric: "sole_holder_chain_items", value: 3 });
  });

  it("ignores a milestone with too little open work to concentrate", () => {
    expect(run(heldBy("alice", 3))).toEqual([]);
  });
});

describe("backlog hygiene", () => {
  const backlog = (count: number, over: Partial<Parameters<typeof item>[0]> = {}) =>
    Array.from({ length: count }, (_, i) =>
      item({ number: 700 + i, status: "Todo", updatedAt: ago(2 * DAY), ...over })
    );
  const run = (type: InsightType, items: ProjectSnapshot["items"]) =>
    detect(withHealthy({ items: [...healthySnapshot().items, ...items] }), type);

  it("groups each gap into one pm insight with the oldest as examples, once the count reaches the minimum", () => {
    const [insight] = run("backlog_unprioritized", backlog(6));
    expect(insight?.roles).toEqual(["pm"]);
    expect(insight?.evidence[0]).toMatchObject({
      metric: "unprioritized_items",
      value: 6,
      threshold: 5,
    });
    expect(insight?.relatedSubjects).toHaveLength(5);
    expect(run("backlog_unprioritized", backlog(4))).toEqual([]);
  });

  it("each type resolves when its gap is closed", () => {
    expect(run("backlog_unprioritized", backlog(6, { priority: "High" }))).toEqual([]);
    expect(run("backlog_unprioritized", backlog(6, { labels: ["priority:high"] }))).toEqual([]);
    expect(run("backlog_unestimated", backlog(6, { estimate: 3 }))).toEqual([]);
    expect(run("backlog_unestimated", backlog(6))).toHaveLength(1);
    expect(run("backlog_stale", backlog(6, { updatedAt: ago(10 * DAY) }))).toEqual([]);
    expect(run("backlog_stale", backlog(6, { updatedAt: ago(45 * DAY) }))).toHaveLength(1);
    expect(run("backlog_orphaned", backlog(6, { milestoneNumber: 1 }))).toEqual([]);
    expect(run("backlog_orphaned", backlog(6, { parentNumber: 40 }))).toEqual([]);
    expect(run("backlog_orphaned", backlog(6))).toHaveLength(1);
  });

  it("does not count epics, sprint work or work already in progress as backlog", () => {
    expect(run("backlog_unestimated", backlog(6, { issueType: "Epic" }))).toEqual([]);
    expect(
      run(
        "backlog_unestimated",
        backlog(6, {
          sprint: { iterationId: "it1", title: "S1", startDate: "2026-03-09", durationDays: 14 },
        })
      )
    ).toEqual([]);
    expect(run("backlog_unestimated", backlog(6, { status: "In Progress" }))).toEqual([]);
  });
});

describe("routing", () => {
  const exhausted = (milestoneNumber?: number) =>
    withHealthy({
      agents: [
        agent({
          id: "a1",
          currentTaskId: "50",
          lastHeartbeat: ago(5 * MIN),
          budget: { used: 1000, total: 1000, ownerId: "a1" },
        }),
      ],
      items: healthySnapshot().items.map((i) => (i.number === 50 ? { ...i, milestoneNumber } : i)),
    });

  it("budget_exhausted reaches the exec only when the owner holds milestone work", () => {
    expect(detect(exhausted(1), "budget_exhausted")[0]?.roles).toContain("exec");
    expect(detect(exhausted(undefined), "budget_exhausted")[0]?.roles).not.toContain("exec");
  });
});

/** In-memory state port. */
class MemoryState implements InsightStatePort {
  doc: InsightStateDocument = emptyInsightState(NOW);
  async read(_projectId: string) {
    return structuredClone(this.doc);
  }
  async update(_projectId: string, mutator: (fresh: InsightStateDocument) => InsightStateDocument) {
    this.doc = mutator(structuredClone(this.doc));
    return this.doc;
  }
}

function serviceFor(snap: ProjectSnapshot, ackTtlHours?: number) {
  const holder = { now: NOW };
  const state = new MemoryState();
  const service = new InsightService({
    snapshots: { take: async () => snap },
    state,
    now: () => holder.now,
    ...(ackTtlHours === undefined
      ? {}
      : { getPolicy: async () => resolveInsightPolicy({ ackTtlHours }) }),
  });
  return { service, holder, state };
}

describe("one cause shows once", () => {
  it("folds a milestone at risk into the blocked chain behind it, listing the folded id", async () => {
    const snap = withHealthy({
      milestones: [
        {
          number: 2,
          title: "v2",
          dueOn: inFuture(10 * DAY),
          state: "open",
          openIssues: 20,
          closedIssues: 14,
        },
      ],
      items: [
        ...healthySnapshot().items,
        ...Array.from({ length: 14 }, (_, i) => closed(500 + i, i, 2, { milestoneNumber: 2 })),
        item({ number: 600, milestoneNumber: 2 }),
        item({ number: 601, milestoneNumber: 2, blockedBy: [{ number: 600, state: "open" }] }),
        item({ number: 602, milestoneNumber: 2, blockedBy: [{ number: 600, state: "open" }] }),
      ],
    });
    const [atRisk] = detect(snap, "milestone_at_risk");
    expect(atRisk?.evidence).toContainEqual({ metric: "root_cause", value: "#600" });

    const { service } = serviceFor(snap);
    const all = await service.listAll("PVT_1");
    const types = all.map((i) => i.type);
    expect(types).toContain("blocked_chain");
    expect(types).not.toContain("milestone_at_risk");
    const root = all.find((i) => i.type === "blocked_chain");
    expect(root?.foldedIds).toEqual([atRisk?.id]);
    expect(root?.roles).toEqual(expect.arrayContaining(["pm", "em", "orchestrator", "exec"]));
  });
});

describe("ack expiry", () => {
  const rateLimited = (): ProjectSnapshot => {
    const base = healthySnapshot();
    return { ...base, meta: { ...base.meta, rateLimitRemaining: 900, rateLimitLimit: 5000 } };
  };
  const ID = "rate_limit_pressure:repo:o/r";
  const ack = (service: InsightService, ttlHours?: number) =>
    service.ack({
      projectId: "PVT_1",
      insightId: ID,
      role: "orchestrator",
      by: "alice",
      ...(ttlHours === undefined ? {} : { ttlHours }),
    });
  // Moving the clock also ages the fixture's agents, so only the acked insight is observed.
  const visible = async (service: InsightService) =>
    (await service.list({ projectId: "PVT_1", role: "orchestrator" })).items
      .map((i) => i.id)
      .filter((id) => id === ID);

  it("an ack hides the insight for the policy ttl, then it shows again", async () => {
    const { service, holder, state } = serviceFor(rateLimited(), 2);
    await ack(service);
    expect(state.doc.acks[`orchestrator|${ID}`]?.expiresAt).toBe(
      new Date(NOW.getTime() + 2 * 60 * MIN).toISOString()
    );
    expect(await visible(service)).toEqual([]);

    holder.now = new Date(NOW.getTime() + 3 * 60 * MIN);
    expect(await visible(service)).toEqual([ID]);
  });

  it("the caller's ttl overrides the policy", async () => {
    const { service, holder } = serviceFor(rateLimited(), 2);
    await ack(service, 10);
    holder.now = new Date(NOW.getTime() + 3 * 60 * MIN);
    expect(await visible(service)).toEqual([]);
    holder.now = new Date(NOW.getTime() + 11 * 60 * MIN);
    expect(await visible(service)).toEqual([ID]);
  });

  it("defaults to the team policy's 168 hours", async () => {
    const { service, state } = serviceFor(rateLimited());
    await ack(service);
    expect(state.doc.acks[`orchestrator|${ID}`]?.expiresAt).toBe(
      new Date(NOW.getTime() + 168 * 60 * MIN).toISOString()
    );
  });

  it("drops expired acks from the stored state on the next full read", async () => {
    const { service, holder, state } = serviceFor(rateLimited(), 1);
    await ack(service);
    holder.now = new Date(NOW.getTime() + 2 * 60 * MIN);
    await visible(service);
    expect(state.doc.acks).toEqual({});
  });
});

describe("a snapshot with no findings stays quiet", () => {
  it("an empty project raises none of the new types", () => {
    const empty = snapshot();
    for (const type of [
      "agent_stale_soon",
      "claim_at_risk",
      "review_sla_forecast",
      "release_unlikely",
      "scope_creep",
      "single_point_of_failure",
      "backlog_unprioritized",
      "backlog_unestimated",
      "backlog_stale",
      "backlog_orphaned",
    ] as const) {
      expect(detect(empty, type), type).toEqual([]);
    }
  });
});
