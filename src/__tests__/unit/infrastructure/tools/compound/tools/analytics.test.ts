import { describe, expect, it, vi } from "vitest";
import {
  type ProjectSnapshot,
  ProjectSnapshotSchema,
} from "../../../../../../domain/insights/snapshot";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeAnalytics } from "../../../../../../infrastructure/tools/compound/tools/analytics/executor";
import { analyticsTool } from "../../../../../../infrastructure/tools/compound/tools/analytics/schema";
import { manageSprintsTool } from "../../../../../../infrastructure/tools/compound/tools/manage_sprints/schema";
import { manageStatusUpdatesTool } from "../../../../../../infrastructure/tools/compound/tools/manage_status_updates/schema";
import { BriefService } from "../../../../../../services/briefs/BriefService";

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

describe("analytics input guard", () => {
  it("requires projectId, requires milestone for release_readiness and rejects unknown parameters", () => {
    expect(explainInvalidCall(analyticsTool, { action: "throughput" })).toMatch(
      /Missing required parameter 'projectId'/
    );
    expect(
      explainInvalidCall(analyticsTool, { action: "release_readiness", projectId: "PVT_1" })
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
