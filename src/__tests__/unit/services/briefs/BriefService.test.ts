import { describe, expect, it, vi } from "vitest";
import type { SwarmAttentionBrief } from "../../../../domain/briefs";
import { NextActionSchema } from "../../../../domain/contract/actions";
import { ValidationError } from "../../../../domain/errors";
import { type ProjectSnapshot, ProjectSnapshotSchema } from "../../../../domain/insights/snapshot";
import { effectOf, effectOfCall } from "../../../../infrastructure/tools/compound/shared/spec";
import {
  compoundSchemas,
  manageStatusUpdatesSchema,
  specTools,
} from "../../../../infrastructure/tools/compound/tools";
import { BriefService } from "../../../../services/briefs/BriefService";
import { compactStatusDraft } from "../../../../services/briefs/helpers";
import type { BriefServiceOptions } from "../../../../services/briefs/types";

const NOW = new Date("2026-12-07T12:00:00Z");
const DAY = 86_400_000;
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

function snap(over: Partial<ProjectSnapshot> & { truncation?: object } = {}): ProjectSnapshot {
  const { truncation, ...rest } = over;
  return ProjectSnapshotSchema.parse({
    meta: {
      projectId: "PVT_1",
      title: "P",
      repo: { owner: "o", repo: "r" },
      takenAt: NOW.toISOString(),
      graphqlCost: 3,
      pages: 1,
      truncation: { notes: [], ...(truncation ?? {}) },
      totals: { items: 0, pullRequests: 0, milestones: 0 },
    },
    items: [],
    milestones: [],
    iterations: [],
    pullRequests: [],
    agents: [],
    platform: { claimDrift: {} },
    ...rest,
  });
}

function service(snapshot: ProjectSnapshot, extra: Partial<BriefServiceOptions> = {}) {
  return new BriefService({ snapshots: { take: async () => snapshot }, now: () => NOW, ...extra });
}

/** Every recommended call must be accepted by the real tool schema. */
function expectValidActions(actions: unknown[]) {
  for (const raw of actions) {
    const a = NextActionSchema.parse(raw);
    const schema = compoundSchemas[a.tool as keyof typeof compoundSchemas];
    expect(schema, `unknown tool ${a.tool}`).toBeDefined();
    const parsed = schema.safeParse(a.args);
    expect(parsed.success, `${a.tool} ${JSON.stringify(a.args)}`).toBe(true);
    // The effect an agent is told is the one discover_tools publishes for that action.
    const tool = specTools.find((t) => t.name === a.tool);
    const declared = tool ? effectOf(tool, String(a.args.action)) : undefined;
    if (declared !== undefined) {
      expect(a.effect, `${a.tool}.${String(a.args.action)}`).toBe(effectOfCall(declared, a.args));
    }
  }
}

describe("BriefService.milestoneHealth", () => {
  // 20 items in milestone 1: `open` still open, the rest closed; `recent` closed in the 14-day window.
  function milestoneSnap(open: number, recent: number, dueInDays?: number, over = {}) {
    const closed = 20 - open;
    const items = [
      ...Array.from({ length: open }, (_, i) => item(100 + i, { milestoneNumber: 1 })),
      ...Array.from({ length: closed }, (_, i) =>
        item(200 + i, {
          milestoneNumber: 1,
          state: "closed",
          closedAt: i < recent ? ago((i + 1) * 0.5 * DAY) : ago(60 * DAY),
        })
      ),
    ];
    return snap({
      items,
      milestones: [
        {
          number: 1,
          title: "v1",
          state: "open",
          openIssues: open,
          closedIssues: closed,
          ...(dueInDays !== undefined ? { dueOn: fromNow(dueInDays * DAY) } : {}),
        },
      ],
      ...over,
    });
  }

  it("adds commitment baseline, 7-day slip and scope growth from the recorded series", async () => {
    const m = (dueOn: string, open: number, closed: number, forecastAt: string) => ({
      number: 1,
      title: "v1",
      dueOn,
      open,
      closed,
      forecastAt,
      verdict: "at_risk" as const,
    });
    const day = (d: string, milestone: ReturnType<typeof m>) => ({
      projectId: "PVT_1",
      day: d,
      generatedAt: `${d}T08:00:00.000Z`,
      truncated: false,
      counts: { open: 0, closed: 0, inProgress: 0, inReview: 0, blocked: 0, ready: 0 },
      closedToday: 0,
      mergedPrsToday: 0,
      milestones: [milestone],
      budgets: [],
      insights: [],
    });
    const series = [
      day("2026-11-30", m("2026-12-15T00:00:00.000Z", 6, 4, "2026-12-14T00:00:00.000Z")),
      day("2026-12-07", m("2026-12-20T00:00:00.000Z", 9, 4, "2026-12-21T00:00:00.000Z")),
    ];
    const brief = await service(milestoneSnap(10, 6, 10), {
      history: { series: async () => series },
    }).milestoneHealth("PVT_1", 1);
    expect(brief.milestones[0]).toMatchObject({
      originalDueOn: "2026-12-15T00:00:00.000Z",
      slipDelta7d: 7,
      scopeBaselineDay: "2026-11-30",
      scopeAddedSinceBaseline: 10,
    });
  });

  it("omits commitment fields and says so when no history exists", async () => {
    const brief = await service(milestoneSnap(10, 6, 10)).milestoneHealth("PVT_1", 1);
    expect(brief.milestones[0]?.slipDelta7d).toBeUndefined();
    expect(brief.milestones[0]?.scopeAddedSinceBaseline).toBeUndefined();
    expect(brief.milestones[0]?.originalDueOn).toBeUndefined();
    expect(brief.caveats.join(" ")).toMatch(/No daily history/);
    const empty = await service(milestoneSnap(10, 6, 10), {
      history: { series: async () => [] },
    }).milestoneHealth("PVT_1", 1);
    expect(empty.milestones[0]?.scopeAddedSinceBaseline).toBeUndefined();
    expect(empty.caveats.join(" ")).toMatch(/no recorded history/);
  });

  it("on_track when the closing rate finishes before the due date", async () => {
    // 14 closed in window = 1/day; 6 open -> 6 days; due in 10.
    const brief = await service(milestoneSnap(6, 14, 10)).milestoneHealth("PVT_1", 1);
    const m = brief.milestones[0];
    expect(m.verdict).toBe("on_track");
    expect(m.rationale).toMatch(/before the due date/);
    expect(brief.snapshot.complete).toBe(true);
    expect(brief.generatedAt).toBe(NOW.toISOString());
  });

  it("at_risk when the slip is within tolerance and carries an action to review open work", async () => {
    // 10 closed in window = 0.714/day; 10 open -> 14 days; due in 12 -> ~2 days late.
    const brief = await service(milestoneSnap(10, 10, 12)).milestoneHealth("PVT_1", "v1");
    const m = brief.milestones[0];
    expect(m.verdict).toBe("at_risk");
    expect(m.slipDays).toBeGreaterThan(0);
    expect(brief.nextActions.length).toBeGreaterThanOrEqual(1);
    expectValidActions(brief.nextActions);
  });

  it("off_track when the projection is far past the due date", async () => {
    // 4 closed in window = 0.29/day; 16 open -> 56 days; due in 10.
    const brief = await service(milestoneSnap(16, 4, 10)).milestoneHealth("PVT_1", 1);
    expect(brief.milestones[0].verdict).toBe("off_track");
  });

  it("off_track when overdue with open items, and says how overdue", async () => {
    const brief = await service(milestoneSnap(5, 5, -3)).milestoneHealth("PVT_1", 1);
    expect(brief.milestones[0].verdict).toBe("off_track");
    expect(brief.milestones[0].daysOverdue).toBe(3);
  });

  it("a past-due milestone whose only scope is two open issues is off_track with open=2, never done", async () => {
    const brief = await service(
      snap({
        items: [item(100, { milestoneNumber: 1 }), item(101, { milestoneNumber: 1 })],
        milestones: [
          {
            number: 1,
            title: "Refund Pilot (overdue)",
            state: "open",
            openIssues: 2,
            closedIssues: 0,
            dueOn: fromNow(-3 * DAY),
          },
        ],
      })
    ).milestoneHealth("PVT_1", 1);
    const m = brief.milestones[0];
    expect(m.verdict).toBe("off_track");
    expect(m.progress).toEqual({ open: 2, closed: 0, percent: 0 });
    expect(m.daysOverdue).toBe(3);
  });

  it("unknown without a due date; done when everything is closed (with a close action)", async () => {
    const unknown = await service(milestoneSnap(5, 5)).milestoneHealth("PVT_1", 1);
    expect(unknown.milestones[0].verdict).toBe("unknown");
    const done = await service(milestoneSnap(0, 5, 5)).milestoneHealth("PVT_1", 1);
    expect(done.milestones[0].verdict).toBe("done");
    expect(done.nextActions[0]).toMatchObject({ tool: "manage_milestones", effect: "write" });
    expectValidActions(done.nextActions);
  });

  it("judges every open milestone worst-first when none is named", async () => {
    const s = snap({
      milestones: [
        { number: 1, title: "fine", state: "open", openIssues: 0, closedIssues: 4 },
        {
          number: 2,
          title: "late",
          state: "open",
          openIssues: 3,
          closedIssues: 1,
          dueOn: ago(2 * DAY),
        },
        { number: 3, title: "shipped", state: "closed", openIssues: 0, closedIssues: 9 },
      ],
    });
    const brief = await service(s).milestoneHealth("PVT_1");
    expect(brief.milestones.map((m) => m.milestone.title)).toEqual(["late", "fine"]);
  });

  it("passes truncation through and never claims completeness", async () => {
    const brief = await service(
      milestoneSnap(6, 14, 10, {
        meta: {
          ...milestoneSnap(6, 14, 10).meta,
          truncation: {
            items: true,
            pullRequests: false,
            milestones: false,
            notes: ["items capped at 2000 of 2310"],
          },
        },
      })
    ).milestoneHealth("PVT_1", 1);
    expect(brief.snapshot.complete).toBe(false);
    expect(brief.snapshot.truncation.items).toBe(true);
    expect(brief.caveats.join(" ")).toMatch(/items capped at 2000 of 2310/);
    expect(brief.caveats.join(" ")).toMatch(/lower bound/);
  });

  it("rejects an unknown milestone instead of returning an empty brief", async () => {
    await expect(service(snap()).milestoneHealth("PVT_1", 99)).rejects.toThrow(/not found/);
  });
});

describe("BriefService.milestoneHealth on a capped item list", () => {
  it("flags the throughput as a lower bound only when items were capped", async () => {
    const items = [item(1, { milestoneNumber: 1, state: "closed", closedAt: ago(DAY) })];
    const milestones = [
      { number: 1, title: "v1", state: "open" as const, openIssues: 4, closedIssues: 1 },
    ];
    const full = await service(snap({ items, milestones })).milestoneHealth("PVT_1");
    const capped = await service(
      snap({ items, milestones, truncation: { items: true } })
    ).milestoneHealth("PVT_1");
    expect(full.milestones[0]?.throughputLowerBound).toBeUndefined();
    expect(capped.milestones[0]?.throughputLowerBound).toBe(true);
  });
});

describe("BriefService.sprintHealth", () => {
  // 10-day sprint that started 5 days ago (50% elapsed); `done` of 10 items closed.
  function sprintSnap(done: number) {
    const start = new Date(NOW.getTime() - 5 * DAY).toISOString().slice(0, 10);
    const items = Array.from({ length: 10 }, (_, i) =>
      item(i + 1, {
        state: i < done ? "closed" : "open",
        createdAt: ago(20 * DAY),
        priority: i === 9 ? "low" : "high",
        sprint: { iterationId: "IT_1", title: "S1", startDate: start, durationDays: 10 },
      })
    );
    return snap({
      items,
      iterations: [{ id: "IT_1", title: "S1", startDate: start, durationDays: 10, done: false }],
    });
  }

  it("is on_track at the ideal burndown, at_risk just behind it, off_track far behind", async () => {
    // started at local midnight 5 days ago -> slightly more than 50% elapsed, so ideal ~ <5 remaining
    expect((await service(sprintSnap(6)).sprintHealth("PVT_1")).health.verdict).toBe("on_track");
    expect((await service(sprintSnap(4)).sprintHealth("PVT_1")).health.verdict).toBe("at_risk");
    const behind = await service(sprintSnap(1)).sprintHealth("PVT_1");
    expect(behind.health.verdict).toBe("off_track");
    expect(behind.health.projectedSpill).toBeGreaterThan(0);
  });

  it("shows the sprint's stored goal, and says so when it cannot be read", async () => {
    const goal = vi.fn(async (sprintId: string) =>
      sprintId === "IT_1" ? "Ship checkout" : undefined
    );
    const withGoal = await service(sprintSnap(6), { sprintGoal: goal }).sprintHealth("PVT_1");
    expect(goal).toHaveBeenCalledWith("IT_1", "PVT_1");
    expect(withGoal.health.goal).toBe("Ship checkout");

    const broken = await service(sprintSnap(6), {
      sprintGoal: async () => {
        throw new Error("rate limited");
      },
    }).sprintHealth("PVT_1");
    expect(broken.health.goal).toBeUndefined();
    expect(broken.caveats.join(" ")).toContain("sprint goal could not be read");
  });

  it("recommends cutting the lowest-priority unclaimed item when work will spill", async () => {
    const brief = await service(sprintSnap(1)).sprintHealth("PVT_1");
    const cut = brief.nextActions.find((a) => a.args.action === "remove_issues");
    // Lowest priority goes first (#10 is the only "low"), then the newest of the rest.
    expect(cut).toMatchObject({
      effect: "write",
      args: { issueIds: expect.arrayContaining(["10", "9"]) },
    });
    expect((cut?.args.issueIds as string[] | undefined)?.[0]).toBe("10");
    expectValidActions(brief.nextActions);
  });

  describe("a sprint that already ended", () => {
    const day = (offset: number) =>
      new Date(NOW.getTime() + offset * DAY).toISOString().slice(0, 10);
    function endedSnap(withNext: boolean) {
      const start = day(-20);
      const items = Array.from({ length: 6 }, (_, i) =>
        item(i + 1, {
          state: i < 2 ? "closed" : "open",
          createdAt: ago(25 * DAY),
          sprint: { iterationId: "IT_1", title: "S1", startDate: start, durationDays: 10 },
        })
      );
      return snap({
        items,
        iterations: [
          { id: "IT_1", title: "S1", startDate: start, durationDays: 10, done: true },
          ...(withNext
            ? [{ id: "IT_2", title: "S2", startDate: day(-10), durationDays: 10, done: false }]
            : []),
        ],
      });
    }

    it("never proposes cutting scope; it carries the open work over to the next sprint", async () => {
      const brief = await service(endedSnap(true)).sprintHealth("PVT_1", "IT_1");
      expect(brief.nextActions.some((a) => a.args.action === "remove_issues")).toBe(false);
      const carry = brief.nextActions.find((a) => a.args.action === "add_issues");
      expect(carry).toMatchObject({
        tool: "manage_sprints",
        effect: "write",
        args: { projectId: "PVT_1", sprintId: "IT_2", issueIds: ["3", "4", "5", "6"] },
      });
      expectValidActions(brief.nextActions);
    });

    it("proposes no write at all when there is no later sprint to carry to", async () => {
      const brief = await service(endedSnap(false)).sprintHealth("PVT_1", "IT_1");
      expect(brief.nextActions.filter((a) => a.effect === "write")).toEqual([]);
    });
  });

  it("never reports a scope-removed figure it cannot know, and says what scopeAdded counts", async () => {
    const brief = await service(sprintSnap(1)).sprintHealth("PVT_1");
    expect(brief.health.scopeRemoved).toBeUndefined();
    expect(brief.caveats.join(" ")).toMatch(/created after the sprint started/);
  });

  it("an on_track sprint needs no decision", async () => {
    expect((await service(sprintSnap(6)).sprintHealth("PVT_1")).nextActions).toEqual([]);
  });

  it("asks for a sprintId when none is running, and rejects an unknown id", async () => {
    await expect(service(snap()).sprintHealth("PVT_1")).rejects.toBeInstanceOf(ValidationError);
    await expect(service(snap()).sprintHealth("PVT_1", "nope")).rejects.toThrow(/not found/);
  });

  it("flags truncation on the sprint scope", async () => {
    const base = sprintSnap(5);
    const brief = await service({
      ...base,
      meta: { ...base.meta, truncation: { ...base.meta.truncation, items: true } },
    }).sprintHealth("PVT_1");
    expect(brief.snapshot.complete).toBe(false);
    expect(brief.caveats.join(" ")).toMatch(/capped item list/);
  });
});

describe("BriefService.releaseReadiness", () => {
  const milestones = [
    { number: 1, title: "v1", state: "open" as const, openIssues: 0, closedIssues: 2 },
  ];
  const pr = (number: number, over: object = {}) => ({
    number,
    title: `PR ${number}`,
    url: "u",
    state: "open" as const,
    isDraft: false,
    createdAt: ago(DAY),
    updatedAt: ago(DAY),
    reviewDecision: "approved" as const,
    ciState: "success" as const,
    linkedIssueNumbers: [1],
    ...over,
  });
  const closedItems = [
    item(1, { milestoneNumber: 1, state: "closed", closedAt: ago(DAY) }),
    item(2, { milestoneNumber: 1, state: "closed", closedAt: ago(DAY) }),
  ];

  it("is ready only when nothing blocks", async () => {
    const brief = await service(snap({ items: closedItems, milestones })).releaseReadiness(
      "PVT_1",
      1
    );
    expect(brief.readiness.ready).toBe(true);
    expect(brief.readiness.blocking).toEqual([]);
    expect(brief.nextActions.length).toBeGreaterThanOrEqual(1);
    expectValidActions(brief.nextActions);
  });

  it("blocks on open issues, red CI and unreviewed PRs with the ref and reason", async () => {
    const s = snap({
      items: [item(3, { milestoneNumber: 1 }), ...closedItems],
      milestones: [{ ...milestones[0], openIssues: 1 }],
      pullRequests: [
        pr(10, { ciState: "failure", linkedIssueNumbers: [3] }),
        pr(11, { reviewDecision: "review_required", linkedIssueNumbers: [1] }),
        pr(12, { linkedIssueNumbers: [99] }), // unrelated PR must not block
      ],
    });
    const brief = await service(s).releaseReadiness("PVT_1", "v1");
    const kinds = brief.readiness.blocking.map((b) => `${b.kind}:${b.ref}`).sort();
    expect(brief.readiness.ready).toBe(false);
    expect(kinds).toEqual(["failing_ci:#10", "open_issue:#3", "unreviewed_pr:#11"]);
    expectValidActions(brief.nextActions);
  });

  it("an approved, green, unmerged PR is still a (merge) blocker", async () => {
    const brief = await service(
      snap({ items: closedItems, milestones, pullRequests: [pr(10)] })
    ).releaseReadiness("PVT_1", 1);
    expect(brief.readiness.blocking.map((b) => b.kind)).toEqual(["open_pr"]);
  });

  it("GitHub's open count beats a capped or off-board item list", async () => {
    const s = snap({
      items: closedItems,
      milestones: [{ ...milestones[0], openIssues: 4 }],
    });
    const brief = await service(s).releaseReadiness("PVT_1", 1);
    expect(brief.readiness.ready).toBe(false);
    expect(brief.readiness.blocking[0].reason).toMatch(/4 open issue/);
  });

  it("is never Ready when a collection was capped: the verdict is unknown with a caveat", async () => {
    for (const capped of ["pullRequests", "items", "milestones"]) {
      const base = snap({ items: closedItems, milestones });
      const brief = await service({
        ...base,
        meta: { ...base.meta, truncation: { ...base.meta.truncation, [capped]: true } },
      }).releaseReadiness("PVT_1", 1);
      expect(brief.snapshot.complete).toBe(false);
      expect(brief.readiness.ready).toBe(false);
      expect(brief.readiness.verdict).toBe("unknown");
      expect(brief.caveats.join(" ")).toMatch(/unknown, not confirmed/);
    }
  });

  it("is never Ready when the agent registry was unreadable", async () => {
    const base = snap({ items: closedItems, milestones });
    const brief = await service({
      ...base,
      platform: { ...base.platform, registryError: "boom" },
    }).releaseReadiness("PVT_1", 1);
    expect(brief.readiness.verdict).toBe("unknown");
  });
});

describe("BriefService.statusUpdateDraft", () => {
  const lateMilestone = {
    number: 1,
    title: "v1",
    state: "open" as const,
    openIssues: 3,
    closedIssues: 1,
    dueOn: ago(2 * DAY),
  };

  it("suggests the worst component status and previews a valid create call without posting", async () => {
    const s = snap({
      milestones: [lateMilestone],
      items: [
        item(1, {
          milestoneNumber: 1,
          state: "closed",
          closedAt: ago(DAY),
          title: "Shipped thing",
        }),
      ],
    });
    const brief = await service(s).statusUpdateDraft("PVT_1");
    expect(brief.draft.suggestedStatus).toBe("OFF_TRACK");
    expect(brief.draft.body).toContain("Shipped thing");
    expect(brief.draft.body).toMatch(/## Risks/);
    const [create] = brief.nextActions;
    expect(create).toMatchObject({ tool: "manage_status_updates", effect: "write" });
    const parsed = manageStatusUpdatesSchema.parse(create.args);
    if (parsed.action !== "create") throw new Error(`expected create, got ${parsed.action}`);
    expect(parsed.status).toBe("OFF_TRACK");
    expect(parsed.body).toBe(brief.draft.body);
    expect(parsed.projectId).toBe("PVT_1");
  });

  it("targetDate is the nearest upcoming due date", async () => {
    const s = snap({
      milestones: [
        { ...lateMilestone, number: 1, title: "far", dueOn: fromNow(30 * DAY) },
        { ...lateMilestone, number: 2, title: "near", dueOn: fromNow(5 * DAY) },
      ],
    });
    const brief = await service(s).statusUpdateDraft("PVT_1");
    expect(brief.draft.targetDate).toBe(fromNow(5 * DAY).slice(0, 10));
  });

  it("is INACTIVE with an explanation when nothing can be judged", async () => {
    const brief = await service(snap()).statusUpdateDraft("PVT_1");
    expect(brief.draft.suggestedStatus).toBe("INACTIVE");
    expect(brief.draft.rationale[0]).toMatch(/No open milestone/);
    expectValidActions(brief.nextActions);
  });

  it("warns the draft is built from a partial snapshot", async () => {
    const base = snap();
    const brief = await service({
      ...base,
      meta: { ...base.meta, truncation: { ...base.meta.truncation, items: true } },
    }).statusUpdateDraft("PVT_1");
    expect(brief.caveats.join(" ")).toMatch(/partial snapshot/);
  });
});

describe("BriefService.sprintPlanPreview", () => {
  const upcoming = fromNow(2 * DAY).slice(0, 10);
  const base = {
    iterations: [{ id: "IT_2", title: "S2", startDate: upcoming, durationDays: 14, done: false }],
  };

  it("fits ranked ready work into capacity and explains what was left out", async () => {
    const s = snap({
      ...base,
      items: [
        item(1, { priority: "high", points: 5 }),
        item(2, { priority: "high", points: 8 }),
        item(3, { priority: "low", points: 3 }),
        item(4, { priority: "medium", points: 1, blockedBy: [{ number: 9, state: "open" }] }),
        item(5, { priority: "high", points: 2, claimedBy: "agent-1" }),
      ],
    });
    const brief = await service(s).sprintPlanPreview("PVT_1", { capacity: 10 });
    // high #1 (5) fits, high #2 (8) does not (5 left), low #3 (3) fits.
    expect(brief.plan.proposed).toEqual(["#1", "#3"]);
    expect(brief.exclusions).toEqual([
      { ref: "#2", reason: expect.stringMatching(/size 8 points exceeds the 5 left/) },
    ]);
    expect(brief.notReady).toEqual({ blocked: 1, claimed: 1, inReview: 0 });
    expect(brief.sprint?.id).toBe("IT_2");
    const add = brief.nextActions.find((a) => a.args.action === "add_issues");
    expect(add?.args.issueIds).toEqual(["1", "3"]);
    expectValidActions(brief.nextActions);
  });

  it("commits carry-over from finished sprints before new work", async () => {
    const old = {
      id: "IT_1",
      title: "S1",
      startDate: ago(20 * DAY).slice(0, 10),
      durationDays: 14,
      done: true,
    };
    const s = snap({
      iterations: [old, ...base.iterations],
      items: [
        item(1, {
          points: 6,
          sprint: { iterationId: "IT_1", title: "S1", startDate: old.startDate, durationDays: 14 },
        }),
        item(2, { points: 6 }),
      ],
    });
    const brief = await service(s).sprintPlanPreview("PVT_1", { capacity: 8 });
    expect(brief.plan.carryOver.refs).toEqual(["#1"]);
    expect(brief.plan.proposed).toEqual([]);
    expect(brief.plan.overcommit.isOvercommitted).toBe(true);
  });

  it("derives capacity from velocity and warns when there is no history to do so", async () => {
    const brief = await service(
      snap({ ...base, items: [item(1, { points: 3 })] })
    ).sprintPlanPreview("PVT_1");
    expect(brief.plan.capacity).toBe(0);
    expect(brief.caveats.join(" ")).toMatch(/No finished sprints/);
  });

  it("flags unestimated work instead of silently sizing it", async () => {
    const brief = await service(
      snap({ ...base, items: [item(1, { points: 3 }), item(2)] })
    ).sprintPlanPreview("PVT_1", { capacity: 10 });
    expect(brief.unestimated).toEqual(["#2"]);
  });
});

describe("BriefService.swarmAttention", () => {
  const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
    id,
    name: id,
    status: "idle",
    ...over,
  });
  const reasons = (b: SwarmAttentionBrief) =>
    b.swarm.attention.items.map((a) => `${a.agentId}:${a.reason}`);

  it("uses one stale threshold with a per-role override", async () => {
    const s = snap({
      agents: [
        agent("w1", {
          role: "worker",
          status: "working",
          currentTaskId: "5",
          lastHeartbeat: ago(60 * 60_000),
        }),
        agent("r1", {
          role: "reviewer",
          status: "working",
          currentTaskId: "6",
          lastHeartbeat: ago(60 * 60_000),
        }),
        agent("w2", {
          role: "worker",
          status: "working",
          currentTaskId: "7",
          lastHeartbeat: ago(10 * 60_000),
        }),
      ],
    });
    const brief = await service(s, {
      stalePolicy: () => ({ defaultMinutes: 30, perRole: { reviewer: 120 } }),
    }).swarmAttention("PVT_1");
    expect(reasons(brief)).toEqual(["w1:stale"]);
    expect(brief.swarm.healthy).toBe(2);
    expect(brief.swarm.agentsTotal).toBe(3);
    expect(brief.swarm.attention.items[0].sinceMinutes).toBe(60);
    expectValidActions(brief.nextActions);
  });

  it("defaults to the 30 minute policy", async () => {
    const s = snap({
      agents: [
        agent("w1", { status: "working", currentTaskId: "5", lastHeartbeat: ago(31 * 60_000) }),
      ],
    });
    expect(reasons(await service(s).swarmAttention("PVT_1"))).toEqual(["w1:stale"]);
  });

  it("never calls needs_review or offline agents stale", async () => {
    const s = snap({
      agents: [
        agent("a", {
          status: "needs_review",
          currentTaskId: "5",
          lastHeartbeat: ago(600 * 60_000),
        }),
        agent("b", { status: "offline", lastHeartbeat: ago(600 * 60_000) }),
      ],
    });
    const brief = await service(s).swarmAttention("PVT_1");
    expect(brief.swarm.attention.items).toEqual([]);
    expect(brief.swarm.healthy).toBe(2);
  });

  it("surfaces exhausted/near budgets and blocked agents first, with the blocked issue to read", async () => {
    const s = snap({
      agents: [
        agent("near", {
          status: "working",
          lastHeartbeat: ago(60_000),
          budget: { used: 85, total: 100 },
        }),
        agent("out", { status: "budget_exhausted", budget: { used: 100, total: 100 } }),
        agent("stuck", { status: "blocked", currentTaskId: "12", lastHeartbeat: ago(60_000) }),
        agent("fine", {
          status: "working",
          lastHeartbeat: ago(60_000),
          budget: { used: 10, total: 100 },
        }),
      ],
    });
    const brief = await service(s).swarmAttention("PVT_1");
    expect(reasons(brief)).toEqual([
      "out:budget_exhausted",
      "stuck:blocked",
      "near:budget_warning",
    ]);
    expect(brief.swarm.attention.items[1]?.next?.[0]?.args).toEqual({
      action: "get",
      issueId: "12",
    });
    expect(brief.swarm.healthy).toBe(1);
    expectValidActions(brief.nextActions);
  });

  it("flags idle agents only while ready work waits, and counts the review queue", async () => {
    const withWork = snap({
      agents: [agent("idle", { lastHeartbeat: ago(60_000) })],
      items: [item(1), item(2, { reviewState: "awaiting_review", updatedAt: ago(90 * 60_000) })],
    });
    const brief = await service(withWork).swarmAttention("PVT_1");
    expect(reasons(brief)).toEqual(["idle:idle_with_work_available"]);
    expect(brief.swarm.unclaimedReady).toBe(1);
    expect(brief.swarm.reviewQueue).toMatchObject({ depth: 1, oldestMinutes: 90 });
    expect(brief.swarm.reviewQueue.items.map((i) => i.taskId)).toEqual(["2"]);
    expectValidActions(brief.nextActions);

    const noWork = snap({ agents: [agent("idle", { lastHeartbeat: ago(60_000) })] });
    expect((await service(noWork).swarmAttention("PVT_1")).swarm.attention.items).toEqual([]);
  });

  it("says the registry was unreadable instead of reporting an empty fleet as healthy", async () => {
    const s = snap({
      platform: {
        claimDrift: { registryClaims: [], boardClaims: [] },
        registryError: "409 conflict",
      },
    });
    const brief = await service(s).swarmAttention("PVT_1");
    expect(brief.registryError).toBe("409 conflict");
    expect(brief.caveats.join(" ")).toMatch(/registry unreadable/i);
  });
});

describe("BriefService.fleetBudget", () => {
  const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
    id,
    name: id,
    status: "working",
    ...over,
  });

  it("rolls subagents into the owner once and orders by urgency", async () => {
    const s = snap({
      agents: [
        agent("root", { budget: { used: 900, total: 1000, warningFraction: 0.8 } }),
        agent("child", { parentId: "root", budget: { used: 900, total: 1000, ownerId: "root" } }),
        agent("ok", { budget: { used: 100, total: 1000 } }),
        agent("gone", { budget: { used: 500, total: 500 } }),
        agent("nobudget"),
      ],
    });
    const brief = await service(s).fleetBudget("PVT_1");
    expect(brief.fleet.owners.map((o) => `${o.agentId}:${o.state}`)).toEqual([
      "gone:exhausted",
      "root:warning",
      "ok:ok",
    ]);
    expect(brief.fleet.usedTokens).toBe(1500); // root counted once, not twice
    expect(brief.fleet.warning).toBe(1);
    expect(brief.fleet.exhausted).toBe(1);
    expect(brief.caveats.join(" ")).toMatch(/nobudget/);
    expect(brief.nextActions.map((a) => a.args.agentId)).toEqual(["gone", "root"]);
    expectValidActions(brief.nextActions);
  });

  it("projects run-out from burn since the window started: same percentage, different ETA", async () => {
    const s = snap({
      agents: [
        agent("fast", { registeredAt: ago(2 * 3_600_000), budget: { used: 500, total: 1000 } }),
        agent("slow", { registeredAt: ago(200 * 3_600_000), budget: { used: 500, total: 1000 } }),
        // A reset restarts the window, whatever the registration date says.
        agent("reset", {
          registeredAt: ago(500 * 3_600_000),
          budget: { used: 500, total: 1000, lastResetAt: ago(2 * 3_600_000) },
        }),
        agent("idle", { registeredAt: ago(3_600_000), budget: { used: 0, total: 1000 } }),
        agent("nostart", { budget: { used: 500, total: 1000 } }),
      ],
    });
    const brief = await service(s).fleetBudget("PVT_1");
    const eta = (id: string) =>
      brief.fleet.owners.find((o) => o.agentId === id)?.projectedExhaustionAt;
    expect(eta("fast")).toBe(fromNow(2 * 3_600_000));
    expect(eta("slow")).toBe(fromNow(200 * 3_600_000));
    expect(eta("reset")).toBe(eta("fast"));
    expect(eta("idle")).toBeUndefined();
    expect(eta("nostart")).toBeUndefined();
    expect(brief.caveats.join(" ")).toMatch(/linear/);
    expect(brief.caveats.join(" ")).not.toMatch(/not recorded/);
  });

  it("recommends nothing when every budget is healthy", async () => {
    const s = snap({ agents: [agent("a", { budget: { used: 1, total: 100 } })] });
    expect((await service(s).fleetBudget("PVT_1")).nextActions).toEqual([]);
  });
});

describe("swarm review queue", () => {
  const agent = (id: string, over: Partial<Agent> = {}): Agent => ({
    id,
    name: id,
    status: "idle",
    ...over,
  });
  it("lists every task awaiting review, longest wait first, each with a reviewer call that is valid against the tool schema", async () => {
    const s = snap({
      agents: [
        agent("rev1", { role: "reviewer", status: "idle", lastHeartbeat: ago(60_000) }),
        agent("w1", { status: "working", lastHeartbeat: ago(60_000) }),
      ],
      items: [
        item(5, {
          reviewState: "awaiting_review",
          status: "In Review",
          claimedBy: "w1",
          updatedAt: ago(30 * 60_000),
        }),
        item(6, { reviewState: "awaiting_review", updatedAt: ago(5 * 60 * 60_000) }),
        item(7, { status: "In Progress" }),
      ],
    });
    const { swarm } = await service(s).swarmAttention("PVT_1");
    expect(swarm.reviewQueue.depth).toBe(2);
    expect(swarm.reviewQueue.items.map((i) => i.taskId)).toEqual(["6", "5"]);
    const first = swarm.reviewQueue.items[0];
    expect(first?.next.map((n) => (n.args as { action: string }).action)).toEqual([
      "checkout_task",
      "validate_work_product",
      "approve_task",
    ]);
    expect(first?.next[2]?.args).toEqual({
      action: "approve_task",
      reviewerId: "rev1",
      taskId: "6",
    });
    expectValidActions(swarm.reviewQueue.items.flatMap((i) => i.next));
  });

  it("review wait runs from the hand-over, so a later comment does not reset it", async () => {
    const s = snap({
      agents: [agent("rev1", { role: "reviewer", status: "idle", lastHeartbeat: ago(60_000) })],
      items: [
        item(8, {
          reviewState: "awaiting_review",
          reviewRequestedAt: ago(6 * 3_600_000),
          updatedAt: ago(60_000), // a comment a minute ago
        }),
      ],
    });
    const { swarm } = await service(s).swarmAttention("PVT_1");
    expect(swarm.reviewQueue.items[0]?.waitingMinutes).toBe(360);
    expect(swarm.reviewQueue.oldestMinutes).toBe(360);
  });

  it("never names the submitter as the reviewer, and asks to register one when nobody else can review", async () => {
    const s = snap({
      agents: [agent("rev1", { role: "reviewer", currentTaskId: "5", status: "working" })],
      items: [item(5, { reviewState: "awaiting_review", claimedBy: "rev1" })],
    });
    const { swarm } = await service(s).swarmAttention("PVT_1");
    const [only] = swarm.reviewQueue.items;
    expect(only?.submittedBy).toBe("rev1");
    expect(only?.next[0]?.args).toMatchObject({ action: "register", role: "reviewer" });
    expectValidActions(only?.next ?? []);
  });
});

describe("BriefService.statusUpdateDraft with empty past-due milestones (live walkthrough)", () => {
  const empty = (n: number) => ({
    number: 100 + n,
    title: `Legacy ${n}`,
    state: "open" as const,
    openIssues: 0,
    closedIssues: 0,
    dueOn: ago((617 + n) * DAY),
  });
  const live = {
    number: 1,
    title: "v1",
    state: "open" as const,
    openIssues: 2,
    closedIssues: 18,
    dueOn: fromNow(30 * DAY),
  };
  const withEmpties = (count: number) =>
    snap({
      milestones: [live, ...Array.from({ length: count }, (_, i) => empty(i + 1))],
      items: Array.from({ length: 18 }, (_, i) =>
        item(200 + i, { milestoneNumber: 1, state: "closed", closedAt: ago((i + 1) * 0.3 * DAY) })
      ).concat([item(300, { milestoneNumber: 1 }), item(301, { milestoneNumber: 1 })]),
    });

  it("judges the status on live work only, not on 25 empty milestones", async () => {
    const brief = await service(withEmpties(25)).statusUpdateDraft("PVT_1");
    expect(brief.draft.suggestedStatus).not.toBe("OFF_TRACK");
    expect(brief.draft.body).not.toMatch(/Legacy/);
    expect(brief.draft.body).not.toMatch(/Decide scope or date/);
    expect(brief.components.map((c) => c.subject)).toEqual(["milestone v1"]);
  });

  it("reports the empties once as housekeeping with a close call", async () => {
    const brief = await service(withEmpties(25)).statusUpdateDraft("PVT_1");
    expect(brief.housekeeping?.count).toBe(25);
    expect(brief.housekeeping?.note).toMatch(/25 empty past-due milestones/);
    expect(brief.housekeeping?.note).toMatch(/\+15 more/);
    const close = brief.nextActions.find((a) => a.args.action === "update");
    expect(close?.args).toMatchObject({ state: "closed", milestoneId: "125" });
    expectValidActions(brief.nextActions);
  });

  it("the tool view carries the body once and stays small", async () => {
    const brief = await service(withEmpties(25)).statusUpdateDraft("PVT_1");
    const view = compactStatusDraft(brief);
    expect(view).not.toHaveProperty("components");
    expect(view.draft).not.toHaveProperty("body");
    const [create] = view.nextActions;
    const parsed = manageStatusUpdatesSchema.parse(create.args);
    if (parsed.action !== "create") throw new Error("expected create");
    expect(parsed.body).toBe(brief.draft.body);
    expect(JSON.stringify(view).length).toBeLessThan(3000);
  });

  it("caps risks and asks to the top few with a +K more line", async () => {
    const late = Array.from({ length: 9 }, (_, i) => ({
      number: 10 + i,
      title: `Late ${i}`,
      state: "open" as const,
      openIssues: 5,
      closedIssues: 1,
      dueOn: ago((i + 1) * DAY),
    }));
    const brief = await service(snap({ milestones: late })).statusUpdateDraft("PVT_1");
    const risks = brief.draft.body.split("## Asks")[0];
    expect((risks.match(/^- /gm) ?? []).length).toBe(6);
    expect(brief.draft.body).toMatch(/…and 4 more/);
    expect(brief.draft.rationale).toHaveLength(6);
  });
});

describe("BriefService.sprintPlanPreview wording and capacity", () => {
  const upcoming = fromNow(2 * DAY).slice(0, 10);
  const iterations = [
    { id: "IT_2", title: "S2", startDate: upcoming, durationDays: 14, done: false },
  ];

  it("agrees in number and asks for a capacity when velocity is unknown", async () => {
    const brief = await service(
      snap({ iterations, items: [item(1), item(2), item(3, { points: 5 })] })
    ).sprintPlanPreview("PVT_1");
    expect(brief.caveats.join(" ")).toMatch(/2 items have no estimate and were sized 1/);
    const one = await service(
      snap({ iterations, items: [item(1), item(3, { points: 5 })] })
    ).sprintPlanPreview("PVT_1");
    expect(one.caveats.join(" ")).toMatch(/1 item has no estimate and was sized 1/);
    const rerun = one.nextActions.find((a) => a.tool === "analytics");
    expect(rerun?.args).toMatchObject({ action: "sprint_plan_preview", capacity: 6 });
    expect(rerun?.reason).toMatch(/real capacity/);
    expectValidActions(one.nextActions);
  });
});
