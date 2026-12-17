import { describe, expect, it, vi } from "vitest";
import {
  type ProjectSnapshot,
  ProjectSnapshotSchema,
  type SnapshotItem,
  SnapshotItemSchema,
} from "../../../../../../domain/insights/snapshot";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeAnalytics } from "../../../../../../infrastructure/tools/compound/tools/analytics/executor";
import { analyticsTool } from "../../../../../../infrastructure/tools/compound/tools/analytics/schema";
import { manageSprintsTool } from "../../../../../../infrastructure/tools/compound/tools/manage_sprints/schema";
import { manageStatusUpdatesTool } from "../../../../../../infrastructure/tools/compound/tools/manage_status_updates/schema";
import { BriefService } from "../../../../../../services/briefs/BriefService";
import type { BriefServiceOptions } from "../../../../../../services/briefs/types";

const NOW = new Date("2026-12-07T12:00:00Z");
const DAY = 86_400_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

function snapshot(over: Partial<ProjectSnapshot> = {}): ProjectSnapshot {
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

const state = vi.hoisted(() => ({ briefs: undefined as unknown }));
vi.mock("../../../../../../infrastructure/tools/compound/shared/services", () => ({
  getBriefService: () => state.briefs,
}));

const useSnapshot = (s: ProjectSnapshot) => {
  state.briefs = new BriefService({ snapshots: { take: async () => s }, now: () => NOW });
};

const HOUR = 3_600_000;
const issue = (number: number): SnapshotItem =>
  SnapshotItemSchema.parse({
    itemId: `PVTI_${number}`,
    number,
    nodeId: `I_${number}`,
    title: `Item ${number}`,
    url: `https://github.com/o/r/issues/${number}`,
    state: "open",
    createdAt: ago(30 * DAY),
    updatedAt: ago(HOUR),
  });

const lateMilestone = {
  number: 1,
  title: "v1",
  state: "open" as const,
  openIssues: 3,
  closedIssues: 1,
  dueOn: ago(2 * DAY),
};

describe("analytics briefs", () => {
  it("status_draft previews the update and its first next action is a valid manage_status_updates create", async () => {
    useSnapshot(snapshot({ milestones: [lateMilestone] }));

    const brief = (await executeAnalytics({ action: "status_draft", projectId: "PVT_1" })) as {
      draft: { suggestedStatus: string; body: string };
      nextActions: Array<{ tool: string; args: unknown; effect: string }>;
    };

    expect(["ON_TRACK", "AT_RISK", "OFF_TRACK", "COMPLETE", "INACTIVE"]).toContain(
      brief.draft.suggestedStatus
    );
    const [create] = brief.nextActions;
    expect(create).toMatchObject({ tool: "manage_status_updates", effect: "write" });
    expect(manageStatusUpdatesTool.schema.safeParse(create.args).success).toBe(true);
  });

  it("status_draft carries the delta since the last posted update, and no delta before a first one", async () => {
    const since = (lastStatusUpdate: BriefServiceOptions["lastStatusUpdate"]) => {
      state.briefs = new BriefService({
        snapshots: { take: async () => snapshot({ milestones: [lateMilestone] }) },
        now: () => NOW,
        lastStatusUpdate,
      });
    };
    since(async () => ({
      id: "SU_1",
      createdAt: ago(3 * DAY),
      status: "ON_TRACK",
      body: "## Shipped\n- nothing",
    }));
    const withDelta = (await executeAnalytics({
      action: "status_draft",
      projectId: "PVT_1",
    })) as {
      delta?: { since: { status: string }; statusChange?: { to: string }; slipped: unknown[] };
      draft: object;
    };
    expect(withDelta.delta?.since.status).toBe("ON_TRACK");
    expect(withDelta.delta?.statusChange?.to).toBe("OFF_TRACK");
    expect(withDelta.delta?.slipped).toHaveLength(1);
    expect(withDelta.draft).not.toHaveProperty("body");

    since(async () => undefined);
    const first = (await executeAnalytics({ action: "status_draft", projectId: "PVT_1" })) as {
      delta?: unknown;
    };
    expect(first.delta).toBeUndefined();
  });

  it("inflight_etas serves the in-flight brief the dashboard reads, with a next call a pm can send", async () => {
    const closed = [2, 4, 4, 6, 8, 20].map((hours, i) => ({
      ...issue(100 + i),
      state: "closed" as const,
      claimedBy: "old",
      claimedAt: ago(5 * DAY + hours * HOUR),
      closedAt: ago(5 * DAY),
    }));
    const late = {
      ...issue(1),
      claimedBy: "a1",
      claimedAt: ago(30 * HOUR),
      status: "In Progress",
    };
    useSnapshot(snapshot({ items: [...closed, late] }));

    const brief = (await executeAnalytics({ action: "inflight_etas", projectId: "PVT_1" })) as {
      basis?: { p50Hours: number; p85Hours: number };
      items: Array<{ task: { number: number }; pace: string }>;
      agents: Array<{ agentId: string; pastTypical: number }>;
      nextActions: Array<{ tool: string }>;
    };
    expect(brief.basis).toMatchObject({ p50Hours: 4, p85Hours: 20 });
    expect(brief.items).toMatchObject([{ task: { number: 1 }, pace: "past_slow_tail" }]);
    expect(brief.agents).toMatchObject([{ agentId: "a1", pastTypical: 1 }]);
    expect(brief.nextActions.map((a) => a.tool)).toContain("agent_manage");
  });

  it("policy_vs_actual lists breached limits first and recommends only reads", async () => {
    useSnapshot(
      snapshot({
        items: [1, 2, 3, 4, 5, 6].map((n) => ({
          ...issue(n),
          claimedBy: "a1",
          claimedAt: ago(HOUR),
          status: "In Progress",
        })),
      })
    );

    const brief = (await executeAnalytics({ action: "policy_vs_actual", projectId: "PVT_1" })) as {
      rows: Array<{ key: string; status: string; actual?: number; offenders: unknown[] }>;
      breached: number;
      nextActions: Array<{ tool: string; effect: string }>;
    };
    expect(brief.rows[0]).toMatchObject({ key: "wip_limit", status: "breached", actual: 6 });
    expect(brief.breached).toBe(1);
    expect(brief.nextActions.length).toBeGreaterThan(0);
    expect(brief.nextActions.every((a) => a.effect === "read")).toBe(true);
  });

  it("milestone_health judges the milestone named by title and says when the snapshot is partial", async () => {
    useSnapshot(snapshot({ milestones: [lateMilestone] }));

    const brief = (await executeAnalytics({
      action: "milestone_health",
      projectId: "PVT_1",
      milestone: "v1",
    })) as { milestones: Array<{ milestone: { title: string } }>; snapshot: { complete: boolean } };

    expect(brief.milestones.map((m) => m.milestone.title)).toEqual(["v1"]);
    expect(brief.snapshot.complete).toBe(true);
  });

  it("release_readiness refuses a milestone that does not exist instead of declaring it ready", async () => {
    useSnapshot(snapshot({ milestones: [lateMilestone] }));

    await expect(
      executeAnalytics({ action: "release_readiness", projectId: "PVT_1", milestone: "v9" })
    ).rejects.toThrow(/v9/);
  });

  it("sprint_plan_preview with no sprint points at a valid manage_sprints call", async () => {
    useSnapshot(snapshot());

    const brief = (await executeAnalytics({
      action: "sprint_plan_preview",
      projectId: "PVT_1",
      capacity: 10,
    })) as { nextActions: Array<{ tool: string; args: unknown }> };

    expect(brief.nextActions.length).toBeGreaterThan(0);
    for (const next of brief.nextActions) {
      expect(next.tool).toBe("manage_sprints");
      expect(manageSprintsTool.schema.safeParse(next.args).success).toBe(true);
    }
  });
});

describe("analytics wave-3 briefs", () => {
  const withIssues = snapshot({
    milestones: [lateMilestone],
    items: [7, 8].map((number) => ({
      itemId: `I${number}`,
      number,
      nodeId: `N${number}`,
      title: `issue ${number}`,
      url: `https://github.com/o/r/issues/${number}`,
      state: "open" as const,
      createdAt: ago(3 * DAY),
      updatedAt: ago(DAY),
      status: "Todo",
    })) as never,
  });

  type Brief = {
    generatedAt: string;
    snapshot: { complete: boolean };
    caveats: string[];
    nextActions: Array<{ tool: string; args: { action: string } }>;
  } & Record<string, unknown>;

  const shapes: Array<[string, Record<string, unknown>, string[]]> = [
    ["exec_summary", {}, ["verdict", "headline", "spend", "decisions"]],
    ["standup", {}, ["shipped", "newlyBlocked", "inReview"]],
    ["capacity", {}, ["demand", "supply", "gaps"]],
    ["assignment_plan", { agentIds: ["a1"] }, ["proposals", "rebalance"]],
    ["agent_scorecards", { days: 7 }, ["agents", "window"]],
    ["trends", { periodDays: 3 }, ["periodDays", "series", "deltas"]],
    ["backlog_health", {}, []],
    ["prd_funnel", {}, ["prds"]],
    ["critical_path", {}, ["path"]],
    ["bottlenecks", {}, []],
  ];

  it.each(shapes)(
    "%s returns the curated brief envelope with only live next calls",
    async (action, extra, keys) => {
      useSnapshot(withIssues);
      const brief = (await executeAnalytics({
        action,
        projectId: "PVT_1",
        ...extra,
      } as never)) as Brief;

      expect(brief.generatedAt).toBe(NOW.toISOString());
      expect(brief.snapshot.complete).toBe(true);
      expect(Array.isArray(brief.caveats)).toBe(true);
      for (const key of keys) expect(brief).toHaveProperty(key);
      // Live = a tool the server lists; briefs also point at each other (analytics) and at milestones.
      const live = new Set([
        "agent_manage",
        "analytics",
        "insights",
        "manage_issues",
        "manage_milestones",
      ]);
      for (const next of brief.nextActions) expect(live.has(next.tool)).toBe(true);
    }
  );

  it("trends states that no history is recorded rather than inventing a series", async () => {
    useSnapshot(withIssues);
    const brief = (await executeAnalytics({
      action: "trends",
      projectId: "PVT_1",
    })) as Brief;
    expect(brief.series).toEqual([]);
    expect(brief.caveats.join(" ")).toMatch(/history/i);
  });

  it("a project the snapshot cannot read is refused, not answered with an empty brief", async () => {
    state.briefs = new BriefService({
      snapshots: {
        take: async () => {
          throw new Error("Project PVT_missing not found");
        },
      },
      now: () => NOW,
    });
    for (const [action] of shapes)
      await expect(executeAnalytics({ action, projectId: "PVT_missing" } as never)).rejects.toThrow(
        /PVT_missing/
      );
  });

  it("rejects knobs a brief does not take", () => {
    expect(explainInvalidCall(analyticsTool, { action: "standup", days: 3 })).toMatch(
      /Unknown parameter 'days'/
    );
    expect(
      explainInvalidCall(analyticsTool, { action: "agent_scorecards", days: 3 })
    ).toBeUndefined();
  });
});

describe("analytics input guard", () => {
  it("accepts a call without projectId (the server default fills it), release_readiness without a milestone (the nearest-due one) and rejects unknown parameters", () => {
    expect(explainInvalidCall(analyticsTool, { action: "throughput" })).toBeUndefined();
    expect(
      explainInvalidCall(analyticsTool, { action: "release_readiness", projectId: "PVT_1" })
    ).toBeUndefined();
    expect(
      explainInvalidCall(analyticsTool, { action: "release_readiness", milestone: 0 })
    ).toMatch(/'milestone'/);
    expect(
      explainInvalidCall(analyticsTool, {
        action: "status_draft",
        projectId: "PVT_1",
        sinceDays: 3,
      })
    ).toMatch(/Unknown parameter 'sinceDays'/);
  });

  it("declares every brief as a read: nothing here may be blocked by read-only mode", () => {
    for (const spec of analyticsTool.specs) expect(spec.effect).toBe("read");
  });
});
