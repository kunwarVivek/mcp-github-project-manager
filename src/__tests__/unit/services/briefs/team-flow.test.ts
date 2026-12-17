import { describe, expect, it } from "vitest";
import { type ProjectSnapshot, ProjectSnapshotSchema } from "../../../../domain/insights/snapshot";
import {
  describeInsightThresholds,
  type InsightThresholdOverrides,
} from "../../../../domain/insights/thresholds";
import { BriefService } from "../../../../services/briefs/BriefService";
import { createLastStatusUpdateReader } from "../../../../services/briefs/last-status-update";
import { postedRisks } from "../../../../services/briefs/status-draft";
import type { BriefServiceOptions } from "../../../../services/briefs/types";

const NOW = new Date("2026-12-07T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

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
    status: "idle",
    lastHeartbeat: ago(5 * 60_000),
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
      graphqlCost: 3,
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

function service(snapshot: ProjectSnapshot, extra: Partial<BriefServiceOptions> = {}) {
  return new BriefService({ snapshots: { take: async () => snapshot }, now: () => NOW, ...extra });
}

/** Six items claimed and closed in 2, 4, 4, 6, 8 and 20 hours: p50 4 h, p85 20 h. */
const closedCycles = [2, 4, 4, 6, 8, 20].map((hours, i) =>
  item(100 + i, {
    state: "closed",
    claimedBy: "old",
    claimedAt: ago(5 * DAY + hours * HOUR),
    closedAt: ago(5 * DAY),
  })
);

describe("BriefService.inflightEtas", () => {
  it("expects an item inside the typical time at claim + p50, and one past it at claim + p85", async () => {
    const s = snap({
      items: [
        ...closedCycles,
        item(1, { claimedBy: "a1", claimedAt: ago(1 * HOUR), status: "In Progress" }),
        item(2, { claimedBy: "a2", claimedAt: ago(10 * HOUR), status: "In Progress" }),
      ],
    });
    const brief = await service(s).inflightEtas("PVT_1");
    expect(brief.basis).toMatchObject({ sampleSize: 6, p50Hours: 4, p85Hours: 20 });
    const first = brief.items.find((i) => i.task.number === 1);
    const second = brief.items.find((i) => i.task.number === 2);
    expect(first).toMatchObject({ pace: "on_pace", spentHours: 1 });
    expect(first?.expectedAt).toBe(new Date(NOW.getTime() - 1 * HOUR + 4 * HOUR).toISOString());
    expect(second).toMatchObject({ pace: "past_typical", spentHours: 10 });
    expect(second?.expectedAt).toBe(new Date(NOW.getTime() - 10 * HOUR + 20 * HOUR).toISOString());
    // Longest running first.
    expect(brief.items.map((i) => i.task.number)).toEqual([2, 1]);
  });

  it("builds the basis from work closed through review (started-at kept, claimed-at cleared)", async () => {
    const reviewed = [2, 4, 4, 6, 8, 20].map((hours, i) =>
      item(200 + i, {
        state: "closed",
        startedAt: ago(5 * DAY + hours * HOUR),
        closedAt: ago(5 * DAY),
      })
    );
    const s = snap({
      items: [
        ...reviewed,
        // Re-claimed after a rejection 1 h ago; the work began 10 h ago.
        item(1, {
          claimedBy: "a1",
          startedAt: ago(10 * HOUR),
          claimedAt: ago(1 * HOUR),
          status: "In Progress",
        }),
      ],
    });
    const brief = await service(s).inflightEtas("PVT_1");
    expect(brief.basis).toMatchObject({ sampleSize: 6, p50Hours: 4, p85Hours: 20 });
    expect(brief.items.find((i) => i.task.number === 1)).toMatchObject({
      pace: "past_typical",
      spentHours: 10,
      startedAt: ago(10 * HOUR),
    });
  });

  it("gives no date past the slow tail and none to blocked work", async () => {
    const s = snap({
      items: [
        ...closedCycles,
        item(1, { claimedBy: "a1", claimedAt: ago(30 * HOUR), status: "In Progress" }),
        item(2, {
          claimedBy: "a2",
          claimedAt: ago(1 * HOUR),
          status: "In Progress",
          blockedBy: [{ number: 9, state: "open" }],
        }),
      ],
    });
    const brief = await service(s).inflightEtas("PVT_1");
    const tail = brief.items.find((i) => i.task.number === 1);
    const blocked = brief.items.find((i) => i.task.number === 2);
    expect(tail?.pace).toBe("past_slow_tail");
    expect(tail?.expectedAt).toBeUndefined();
    expect(blocked?.pace).toBe("blocked");
    expect(blocked?.expectedAt).toBeUndefined();
    expect(brief.nextActions.some((a) => a.tool === "agent_manage")).toBe(true);
  });

  it("estimates nothing, and says why, when too few items closed", async () => {
    const s = snap({
      items: [
        ...closedCycles.slice(0, 2),
        item(1, { claimedBy: "a1", claimedAt: ago(1 * HOUR), status: "In Progress" }),
      ],
    });
    const brief = await service(s).inflightEtas("PVT_1");
    expect(brief.basis).toBeUndefined();
    expect(brief.items[0]).toMatchObject({ pace: "unknown" });
    expect(brief.items[0].expectedAt).toBeUndefined();
    expect(brief.caveats.join(" ")).toMatch(/at least 5 are needed/);
  });

  it("rolls items up per agent and leaves work in review out", async () => {
    const s = snap({
      items: [
        ...closedCycles,
        item(1, { claimedBy: "a1", claimedAt: ago(1 * HOUR), status: "In Progress" }),
        item(2, { claimedBy: "a1", claimedAt: ago(10 * HOUR), status: "In Progress" }),
        item(3, { claimedBy: "a1", claimedAt: ago(2 * HOUR), status: "In Review" }),
      ],
    });
    const brief = await service(s).inflightEtas("PVT_1");
    expect(brief.total).toBe(2);
    expect(brief.agents).toHaveLength(1);
    expect(brief.agents[0]).toMatchObject({ agentId: "a1", items: 2, pastTypical: 1 });
    expect(Date.parse(brief.agents[0].firstDoneAt as string)).toBeLessThan(
      Date.parse(brief.agents[0].allDoneAt as string)
    );
  });
});

describe("BriefService.policyVsActual", () => {
  const thresholds = (over: InsightThresholdOverrides) => () => describeInsightThresholds(over);

  it("flags a WIP breach against the team's own limit and marks the limit as changed", async () => {
    const s = snap({
      items: [1, 2, 3].map((n) =>
        item(n, { claimedBy: "a1", claimedAt: ago(HOUR), status: "In Progress" })
      ),
    });
    const brief = await service(s, { thresholds: thresholds({ wipLimit: 2 }) }).policyVsActual(
      "PVT_1"
    );
    const wip = brief.rows.find((r) => r.key === "wip_limit");
    expect(wip).toMatchObject({
      limit: 2,
      actual: 3,
      breaches: 1,
      status: "breached",
      overridden: true,
    });
    expect(wip?.offenders).toEqual([{ subject: "a1", value: 3 }]);
    expect(brief.rows[0].key).toBe("wip_limit");
    expect(brief.breached).toBeGreaterThanOrEqual(1);
    // The same work under the default limit of 5 is within it, and unmarked.
    const calm = await service(s).policyVsActual("PVT_1");
    expect(calm.rows.find((r) => r.key === "wip_limit")).toMatchObject({
      status: "within",
      overridden: false,
    });
  });

  it("measures the review wait against the review SLA and names the offender", async () => {
    const s = snap({
      items: [
        item(7, {
          status: "In Review",
          reviewState: "awaiting_review",
          reviewRequestedAt: ago(30 * HOUR),
        }),
        item(8, {
          status: "In Review",
          reviewState: "awaiting_review",
          reviewRequestedAt: ago(2 * HOUR),
        }),
      ],
    });
    const brief = await service(s, { reviewSlaHours: () => 24 }).policyVsActual("PVT_1");
    const review = brief.rows.find((r) => r.key === "review_sla");
    expect(review).toMatchObject({ limit: 24, actual: 30, breaches: 1, status: "breached" });
    expect(review?.offenders[0].ref?.number).toBe(7);
  });

  it("calls a silent claim holder breached by the stale verdict, and nothing-to-measure idle, not within", async () => {
    const s = snap({
      items: [item(5, { claimedBy: "a1", claimedAt: ago(5 * HOUR), status: "In Progress" })],
      agents: [
        agent("a1", {
          status: "working",
          currentTaskId: "5",
          lastHeartbeat: ago(3 * HOUR),
          registeredAt: ago(DAY),
        }),
      ],
    });
    const brief = await service(s).policyVsActual("PVT_1");
    const stale = brief.rows.find((r) => r.key === "stale_agent");
    expect(stale).toMatchObject({ limit: 30, breaches: 1, status: "breached" });
    expect(stale?.actual).toBe(180);
    expect(brief.rows.find((r) => r.key === "rejection_loop")?.status).toBe("idle");
    expect(brief.rows.find((r) => r.key === "pr_stale")?.actual).toBeUndefined();
  });

  it("counts a rejection loop at the limit, not above it", async () => {
    const s = snap({ items: [item(3, { rejectionCount: 2 }), item(4, { rejectionCount: 1 })] });
    const loop = (await service(s).policyVsActual("PVT_1")).rows.find(
      (r) => r.key === "rejection_loop"
    );
    expect(loop).toMatchObject({ limit: 2, actual: 2, breaches: 1, status: "breached" });
  });
});

describe("BriefService.statusUpdateDraft since the last update", () => {
  const POSTED = ago(3 * DAY);
  const lateMilestone = (dueOn: string) => ({
    number: 1,
    title: "v1",
    state: "open" as const,
    openIssues: 3,
    closedIssues: 1,
    dueOn,
  });
  const last = (body: string, status: string | null = "ON_TRACK") => ({
    lastStatusUpdate: async () => ({ id: "SU_1", createdAt: POSTED, status, body }),
  });

  it("separates what shipped since the post from what shipped before it", async () => {
    const s = snap({
      items: [
        item(1, { state: "closed", closedAt: ago(1 * DAY), title: "After" }),
        item(2, { state: "closed", closedAt: ago(5 * DAY), title: "Before" }),
      ],
    });
    const brief = await service(s, last("## Shipped\n- #2 Before")).statusUpdateDraft("PVT_1");
    expect(brief.delta?.shipped.map((r) => r.number)).toEqual([1]);
    expect(brief.delta?.shippedTotal).toBe(1);
    expect(brief.draft.body).toContain("#1 After");
    expect(brief.draft.body).not.toContain("#2 Before");
  });

  it("lists a milestone that became overdue since the post as slipped, and a new risk, in the send-ready body", async () => {
    const s = snap({ milestones: [lateMilestone(ago(1 * DAY))] });
    const brief = await service(s, last("## Shipped\n- nothing")).statusUpdateDraft("PVT_1");
    expect(brief.delta?.slipped).toMatchObject([{ title: "v1", daysOverdue: 1 }]);
    expect(brief.delta?.statusChange).toEqual({ from: "ON_TRACK", to: "OFF_TRACK" });
    expect(brief.delta?.newRisks[0]).toContain("milestone v1");
    expect(brief.draft.body).toMatch(/## Changed since the last update/);
    expect(brief.draft.body).toContain("Status moved from ON_TRACK to OFF_TRACK.");
    const create = brief.nextActions[0];
    expect((create.args as { body: string }).body).toBe(brief.draft.body);
  });

  it("compares against a last update posted without a verdict: no status change is claimed", async () => {
    const s = snap({ milestones: [lateMilestone(ago(1 * DAY))] });
    const brief = await service(s, last("## Shipped\n- nothing", null)).statusUpdateDraft("PVT_1");
    expect(brief.delta?.since).toEqual({ postedAt: POSTED, status: null });
    expect(brief.delta?.statusChange).toBeUndefined();
    expect(brief.draft.body).not.toContain("Status moved");
  });

  it("does not call a risk new when the last update already named its subject, and reports resolved ones", async () => {
    const s = snap({ milestones: [lateMilestone(ago(10 * DAY))] });
    const body =
      "## Risks\n- milestone v1: 4 days late\n- #77 CI is failure: flaky\n\n## Asks\n- x";
    const brief = await service(s, last(body, "OFF_TRACK")).statusUpdateDraft("PVT_1");
    expect(brief.delta?.newRisks).toEqual([]);
    expect(brief.delta?.resolvedRisks).toEqual(["#77 CI is failure: flaky"]);
    expect(brief.delta?.slipped).toEqual([]);
    expect(brief.delta?.statusChange).toBeUndefined();
  });

  it("matches a risk on its whole subject: `milestone v1` is not `milestone v1.1`", async () => {
    const s = snap({ milestones: [lateMilestone(ago(10 * DAY))] });
    const body = "## Risks\n- milestone v1.1: 4 days late\n\n## Asks\n- x";
    const brief = await service(s, last(body, "OFF_TRACK")).statusUpdateDraft("PVT_1");
    expect(brief.delta?.newRisks.map((r) => r.slice(0, 13))).toEqual(["milestone v1:"]);
    expect(brief.delta?.resolvedRisks).toEqual(["milestone v1.1: 4 days late"]);
  });

  it("says so when no status was posted before, and when the last one cannot be read", async () => {
    const none = service(snap(), { lastStatusUpdate: async () => undefined });
    const first = await none.statusUpdateDraft("PVT_1");
    expect(first.delta).toBeUndefined();
    expect(first.caveats.join(" ")).toMatch(/first/);
    const failing = service(snap(), {
      lastStatusUpdate: async () => {
        throw new Error("boom");
      },
    });
    const broken = await failing.statusUpdateDraft("PVT_1");
    expect(broken.delta).toBeUndefined();
    expect(broken.caveats.join(" ")).toContain("boom");
    expect(broken.draft.body).not.toContain("Changed since");
  });

  it("reads the risks section of a posted body only", () => {
    expect(postedRisks("## Shipped\n- a\n\n## Risks\n- r1\n* r2\n\n## Asks\n- ask")).toEqual([
      "r1",
      "r2",
    ]);
    expect(postedRisks("no sections")).toEqual([]);
  });
});

describe("createLastStatusUpdateReader", () => {
  const row = (id: string, body: string) => ({
    id,
    body,
    status: "ON_TRACK",
    createdAt: "2026-12-01T00:00:00Z",
  });

  it("skips sprint goals, which are stored as status updates, and pages on", async () => {
    const pages = [
      {
        statusUpdates: [row("g1", "**Sprint goal: S**\n\nShip\n\n<!-- sprint-goal:it-1 -->")],
        pageInfo: { hasNextPage: true, endCursor: "c1" },
      },
      { statusUpdates: [row("s1", "## Shipped\n- x")], pageInfo: { hasNextPage: false } },
    ];
    const cursors: Array<string | undefined> = [];
    const read = createLastStatusUpdateReader(async (_p, _n, after) => {
      cursors.push(after);
      return pages[cursors.length - 1];
    });
    expect((await read("PVT_1"))?.id).toBe("s1");
    expect(cursors).toEqual([undefined, "c1"]);
  });

  it("returns undefined when only sprint goals exist", async () => {
    const read = createLastStatusUpdateReader(async () => ({
      statusUpdates: [row("g1", "goal\n<!-- sprint-goal:it-1 -->")],
      pageInfo: { hasNextPage: false },
    }));
    expect(await read("PVT_1")).toBeUndefined();
  });
});
