import { describe, expect, it, vi } from "vitest";
import {
  type AssignmentPlanner,
  createAssignmentPreview,
} from "../../../../services/briefs/assignment-preview";

const assignment = (agentId: string, issueNumber: number) => ({
  agentId,
  agentName: agentId,
  issueNumber,
  issueTitle: `Issue ${issueNumber}`,
  matchScore: 0.9,
  reason: "matches skills",
});

describe("createAssignmentPreview", () => {
  it("only ever plans: both planners are called with dryRun true", async () => {
    const smartAssign = vi.fn(async () => ({ assignments: [assignment("a1", 5)] }));
    const rebalance = vi.fn(async () => ({
      reclaimedTasks: [{ agentId: "old", taskId: "9", heartbeatAgeMinutes: 90 }],
      assignments: [assignment("a2", 9)],
    }));
    const planner: AssignmentPlanner = { smartAssign, rebalance };
    const out = await createAssignmentPreview(planner).preview("PVT_1", { agentIds: ["a1", "a2"] });
    expect(smartAssign).toHaveBeenCalledWith({
      projectId: "PVT_1",
      agentIds: ["a1", "a2"],
      dryRun: true,
    });
    expect(rebalance).toHaveBeenCalledWith({
      projectId: "PVT_1",
      agentIds: ["a1", "a2"],
      dryRun: true,
    });
    expect(out.proposals).toEqual([
      { agentId: "a1", issueNumber: 5, score: 0.9, reason: "matches skills" },
    ]);
    expect(out.rebalance).toEqual([
      expect.objectContaining({ fromAgentId: "old", toAgentId: "a2", issueNumber: 9 }),
    ]);
    expect(out.rebalance[0]?.reason).toMatch(/90 min/);
  });

  it("reports a reclaimed claim nobody can take yet, without a target", async () => {
    const planner: AssignmentPlanner = {
      smartAssign: async () => ({ assignments: [] }),
      rebalance: async () => ({
        reclaimedTasks: [{ agentId: "old", taskId: "9" }],
        assignments: [],
      }),
    };
    const out = await createAssignmentPreview(planner).preview("PVT_1");
    expect(out.rebalance[0]).toMatchObject({ fromAgentId: "old", issueNumber: 9 });
    expect(out.rebalance[0]).not.toHaveProperty("toAgentId");
  });
});
