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

/**
 * A submitter waiting on its verdict: submit_for_review clears the board's claim (the item is
 * `review`, nobody in `Claimed By`) and leaves the registry agent `needs_review` on the task.
 */
const submitter = (id: string, taskNumber: number) =>
  agent({ id, role: "engineer", status: "needs_review", currentTaskId: String(taskNumber) });

describe("pr_merged_unsettled", () => {
  it("raises, with the exact approve call, when a task in review has a merged PR", () => {
    const found = detect({
      items: [item({ number: 60, status: "In Review", agentStatus: "review" })],
      pullRequests: [
        pr({ number: 61, state: "merged", linkedIssueNumbers: [60], updatedAt: ago(180 * MIN) }),
      ],
      agents: [reviewer, submitter("a1", 60)],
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
    expect(found[0].next[0].reason).toContain("frees a1");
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
    expect(insight.agentIds).toEqual(["a2"]);
  });

  it("catches an issue GitHub closed on merge while its submitter still waits on a verdict", () => {
    const [insight] = detect({
      items: [closed(64, 0.1, 1, { agentStatus: "review", reviewState: "awaiting_review" })],
      agents: [reviewer, submitter("a3", 64)],
    });

    expect(insight.headline).toContain("#64 is closed but a3's claim is still review");
    expect(insight.next[0].args).toMatchObject({ action: "approve_task", taskId: "64" });
    expect(insight.agentIds).toEqual(["a3"]);
  });

  it("catches an issue closed under a claim the board still carries", () => {
    const [insight] = detect({
      items: [closed(72, 0.1, 1, { agentStatus: "in_progress", claimedBy: "a4" })],
      agents: [reviewer],
    });

    expect(insight.next[0].args).toMatchObject({
      action: "submit_for_review",
      agentId: "a4",
      taskId: "72",
    });
  });

  it("prefers the board's claim over the registry's when both name the issue", () => {
    const [insight] = detect({
      items: [item({ number: 73, agentStatus: "in_progress", claimedBy: "a5" })],
      pullRequests: [pr({ number: 74, state: "merged", linkedIssueNumbers: [73] })],
      agents: [reviewer, agent({ id: "a6", status: "working", currentTaskId: "73" })],
    });

    expect(insight.agentIds).toEqual(["a5"]);
  });

  it("asks for a reviewer to be registered when none exists, rather than naming a made-up one", () => {
    const [insight] = detect({
      items: [item({ number: 65, agentStatus: "review" })],
      pullRequests: [pr({ number: 66, state: "merged", linkedIssueNumbers: [65] })],
      agents: [submitter("a1", 65)],
    });

    expect(insight.next[0].args).toMatchObject({ action: "register", role: "reviewer" });
  });

  it("stays silent for settled work, work nobody holds and open PRs", () => {
    expect(
      detect({
        items: [
          // Approved: the board says so even if a registry pointer lingers.
          closed(67, 1, 1, { agentStatus: "completed" }),
          // Awaiting its review, the PR has not merged.
          item({ number: 68, agentStatus: "review" }),
          // Merged PR, but no agent ever held the issue.
          item({ number: 69 }),
          // Closed, and no agent holds it.
          closed(75, 1, 1),
        ],
        pullRequests: [
          pr({ number: 70, state: "open", linkedIssueNumbers: [68] }),
          pr({ number: 71, state: "merged", linkedIssueNumbers: [69] }),
        ],
        agents: [
          agent({ id: "a1", role: "engineer", status: "idle", currentTaskId: "67" }),
          submitter("a7", 68),
        ],
      })
    ).toEqual([]);
  });

  it("only recommends calls the tool schemas accept", () => {
    const found = detect({
      items: [
        item({ number: 60, agentStatus: "review" }),
        item({ number: 62, agentStatus: "in_progress", claimedBy: "a2" }),
      ],
      pullRequests: [
        pr({ number: 61, state: "merged", linkedIssueNumbers: [60] }),
        pr({ number: 63, state: "merged", linkedIssueNumbers: [62] }),
      ],
      agents: [reviewer, submitter("a1", 60)],
    });
    expect(found).toHaveLength(2);
    for (const call of found.flatMap((i) => i.next)) {
      const schema = compoundSchemas[call.tool as keyof typeof compoundSchemas];
      expect(schema.safeParse(call.args).success, JSON.stringify(call.args)).toBe(true);
    }
  });
});
