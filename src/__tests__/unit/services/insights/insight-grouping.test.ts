import { describe, expect, it } from "vitest";
import { collapseSimilar } from "../../../../domain/insights/grouping";
import type { ProjectSnapshot } from "../../../../domain/insights/snapshot";
import { emptyInsightState } from "../../../../domain/insights/state";
import type { Insight } from "../../../../domain/insights/types";
import { InsightService } from "../../../../services/insights/InsightService";
import { closed, DAY, inFuture, NOW, snapshot } from "./snapshotFixture";

function serviceFor(snap: ProjectSnapshot) {
  const doc = emptyInsightState(NOW);
  return new InsightService({
    snapshots: { take: async () => snap },
    state: { read: async () => doc, update: async (mutate) => mutate(doc) },
    now: () => NOW,
  });
}

/** Six forgotten milestones (open issues, nothing closed in 14d) and one that is really slipping. */
function milestoneBoard(): ProjectSnapshot {
  const legacy = Array.from({ length: 6 }, (_, i) => ({
    number: 10 + i,
    title: `legacy-${i}`,
    dueOn: inFuture(30 * DAY),
    state: "open" as const,
    openIssues: 3,
    closedIssues: 0,
  }));
  return snapshot({
    milestones: [
      ...legacy,
      {
        number: 2,
        title: "v2",
        dueOn: inFuture(10 * DAY),
        state: "open",
        openIssues: 11,
        closedIssues: 14,
      },
    ],
    // 14 closed in the last 14 days (1/day) against 11 open: finishes about a day late.
    items: Array.from({ length: 14 }, (_, i) => closed(500 + i, i, 2, { milestoneNumber: 2 })),
  });
}

describe("insights.list grouping and ranking (3ib.6)", () => {
  it("ranks the milestone that is really slipping first and folds the legacy ones into one item", async () => {
    const result = await serviceFor(milestoneBoard()).list({
      projectId: "PVT_1",
      role: "exec",
      types: ["milestone_at_risk"],
    });

    expect(result.items).toHaveLength(2);
    const [live, legacy] = result.items;
    expect(live?.headline).toMatch(/v2 will miss .* by ~1d/);
    expect(live?.group).toBeUndefined();
    expect(legacy?.group?.count).toBe(6);
    expect(legacy?.group?.refs).toHaveLength(3);
    expect(legacy?.headline).toMatch(/\(\+5 similar\)$/);
    expect(legacy?.next).toHaveLength(1);
    expect(legacy?.score).toBeLessThan(live?.score ?? 0);
  });

  it("the folded group keeps its id while look-alike members come and go", async () => {
    const snap = milestoneBoard();
    const service = serviceFor(snap);
    const { items } = await service.list({
      projectId: "PVT_1",
      role: "exec",
      types: ["milestone_at_risk"],
    });
    const groupId = items[1]?.id as string;

    // A seventh forgotten milestone appears: same group id.
    const bigger = serviceFor({
      ...snap,
      milestones: [
        ...snap.milestones,
        {
          number: 99,
          title: "legacy-6",
          dueOn: inFuture(30 * DAY),
          state: "open",
          openIssues: 4,
          closedIssues: 0,
        },
      ],
    });
    const again = await bigger.list({
      projectId: "PVT_1",
      role: "exec",
      types: ["milestone_at_risk"],
    });
    expect(again.items[1]?.id).toBe(groupId);
    expect(again.items[1]?.group?.count).toBe(7);
  });

  it("leaves fewer than three look-alikes as separate insights", () => {
    const make = (ref: string): Insight =>
      ({
        id: `stalled_item:issue:${ref}`,
        family: "flow_blockers",
        type: "stalled_item",
        severity: "medium",
        score: 40,
        headline: `Issue ${ref} stalled for 9d`,
        evidence: [],
        subject: { kind: "issue", ref },
        relatedSubjects: [],
        roles: ["pm"],
        next: [{ tool: "manage_issues", args: { action: "get" }, effect: "read", reason: "Read" }],
        firstSeenAt: NOW.toISOString(),
      }) as Insight;
    expect(collapseSimilar([make("#1"), make("#2")])).toHaveLength(2);
    const folded = collapseSimilar([make("#1"), make("#2"), make("#3")]);
    expect(folded).toHaveLength(1);
    expect(folded[0]?.group).toEqual({ count: 3, refs: ["#1", "#2", "#3"] });
  });
});
