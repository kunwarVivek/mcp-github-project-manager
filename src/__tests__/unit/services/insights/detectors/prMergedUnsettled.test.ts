import { describe, expect, it } from "vitest";
import type { ProjectSnapshot } from "../../../../../domain/insights/snapshot";
import { compoundSchemas } from "../../../../../infrastructure/tools/compound/tools";
import { DEFAULT_INSIGHT_POLICY } from "../../../../../services/insights/detectors";
import { detectPrMergedUnsettled } from "../../../../../services/insights/detectors/pr-merged-unsettled";
import { agent, ago, closed, healthySnapshot, item, NOW, pr } from "../snapshotFixture";

const MIN = 60_000;
const detect = (over: Partial<ProjectSnapshot>) =>
  detectPrMergedUnsettled({ ...healthySnapshot(), ...over }, DEFAULT_INSIGHT_POLICY, NOW);

const reviewer = agent({ id: "rev1", role: "reviewer", status: "idle" });

describe("pr_merged_unsettled", () => {
  it("raises, with the exact approve call, when a task in review has a merged PR", () => {
    const found = detect({
      items: [item({ number: 60, status: "In Review", agentStatus: "review", claimedBy: "a1" })],
      pullRequests: [
        pr({ number: 61, state: "merged", linkedIssueNumbers: [60], updatedAt: ago(180 * MIN) }),
      ],
      agents: [reviewer],
    });

    expect(found).toHaveLength(1);
    expect(found[0].subject.ref).toBe("#60");
    expect(found[0].headline).toContain("PR #61 merged");
    expect(found[0].next[0]).toMatchObject({
      tool: "agent_work",
      effect: "write",
      args: { action: "approve_task", reviewerId: "rev1", taskId: "60" },
    });
    expect(found[0].agentIds).toEqual(["a1"]);
  });

  it("tells the holder to submit work that merged without ever reaching review", () => {
    const [insight] = detect({
      items: [
        item({ number: 62, status: "In Progress", agentStatus: "in_progress", claimedBy: "a2" }),
      ],
      pullRequests: [pr({ number: 63, state: "merged", linkedIssueNumbers: [62] })],
      agents: [reviewer],
    });

    expect(insight.next[0]).toMatchObject({
      args: { action: "submit_for_review", agentId: "a2", taskId: "62" },
    });
  });

  it("catches an issue GitHub closed on merge whose claim was never settled", () => {
    const [insight] = detect({
      items: [
        closed(64, 0.1, 1, {
          agentStatus: "review",
          claimedBy: "a3",
          reviewState: "awaiting_review",
        }),
      ],
      agents: [reviewer],
    });

    expect(insight.headline).toContain("#64 is closed");
    expect(insight.next[0].args).toMatchObject({ action: "approve_task", taskId: "64" });
  });

  it("asks for a reviewer to be registered when none exists, rather than naming a made-up one", () => {
    const [insight] = detect({
      items: [item({ number: 65, agentStatus: "review", claimedBy: "a1" })],
      pullRequests: [pr({ number: 66, state: "merged", linkedIssueNumbers: [65] })],
      agents: [],
    });

    expect(insight.next[0].args).toMatchObject({ action: "register", role: "reviewer" });
  });

  it("stays silent for settled work and for open PRs", () => {
    expect(
      detect({
        items: [
          closed(67, 1, 1, { agentStatus: "completed", claimedBy: "a1" }),
          item({ number: 68, agentStatus: "review", claimedBy: "a1" }),
          item({ number: 69 }),
        ],
        pullRequests: [
          pr({ number: 70, state: "open", linkedIssueNumbers: [68] }),
          pr({ number: 71, state: "merged", linkedIssueNumbers: [69] }),
        ],
      })
    ).toEqual([]);
  });

  it("only recommends calls the tool schemas accept", () => {
    const found = detect({
      items: [
        item({ number: 60, agentStatus: "review", claimedBy: "a1" }),
        item({ number: 62, agentStatus: "in_progress", claimedBy: "a2" }),
      ],
      pullRequests: [
        pr({ number: 61, state: "merged", linkedIssueNumbers: [60] }),
        pr({ number: 63, state: "merged", linkedIssueNumbers: [62] }),
      ],
      agents: [reviewer],
    });
    for (const call of found.flatMap((i) => i.next)) {
      const schema = compoundSchemas[call.tool as keyof typeof compoundSchemas];
      expect(schema.safeParse(call.args).success, JSON.stringify(call.args)).toBe(true);
    }
  });
});
