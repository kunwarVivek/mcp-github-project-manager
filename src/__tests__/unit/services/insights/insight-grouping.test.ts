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
    state: { read: async () => doc, update: async (_projectId, mutate) => mutate(doc) },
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
    expect([...(legacy?.group?.refs ?? [])].sort()).toEqual(["10", "11", "12", "13", "14", "15"]);
    expect(legacy?.group?.refs[0]).toBe(legacy?.subject.ref);
    expect(legacy?.headline).toMatch(/\(\+5 similar\)$/);
    expect(legacy?.next).toHaveLength(1);
    expect(legacy?.score).toBeLessThan(live?.score ?? 0);
  });

  describe("ack and snooze of a folded group act on its current members", () => {
    const legacyMilestone = (n: number, title: string) => ({
      number: n,
      title,
      dueOn: inFuture(30 * DAY),
      state: "open" as const,
      openIssues: 3,
      closedIssues: 0,
    });
    const list = (service: InsightService) =>
      service.list({ projectId: "PVT_1", role: "exec", types: ["milestone_at_risk"] });
    const shared = () => {
      const doc = emptyInsightState(NOW);
      const mk = (snap: ProjectSnapshot) =>
        new InsightService({
          snapshots: { take: async () => snap },
          state: {
            read: async () => doc,
            update: async (_projectId, mutate) => {
              const next = mutate(doc);
              Object.assign(doc, next);
              return next;
            },
          },
          now: () => NOW,
        });
      return { doc, mk };
    };
    const board = (count: number) => {
      const base = milestoneBoard();
      return {
        ...base,
        milestones: [
          ...Array.from({ length: count }, (_, i) => legacyMilestone(10 + i, `legacy-${i}`)),
          ...base.milestones.filter((m) => m.number === 2),
        ],
      };
    };

    it("a member that appears after the ack is still listed", async () => {
      const { doc, mk } = shared();
      const first = await list(mk(board(3)));
      const group = first.items.find((i) => i.group !== undefined);
      expect(group?.group?.count).toBe(3);

      const outcome = await mk(board(3)).ack({
        projectId: "PVT_1",
        insightId: group?.id as string,
        role: "exec",
        by: "me",
      });
      expect(outcome.ok).toBe(true);
      expect(Object.keys(doc.acks)).toHaveLength(3);

      const after = await list(mk(board(4)));
      const legacy = after.items.filter((i) => i.headline.includes("legacy"));
      expect(legacy).toHaveLength(1);
      expect(legacy[0]?.group).toBeUndefined();
      expect(legacy[0]?.subject.ref).toBe("13");
      expect(after.suppressed.count).toBe(3);
    });

    it("a worsened member resurfaces on its own", async () => {
      const { mk } = shared();
      const first = await list(mk(board(3)));
      const group = first.items.find((i) => i.group !== undefined);
      await mk(board(3)).ack({
        projectId: "PVT_1",
        insightId: group?.id as string,
        role: "exec",
        by: "me",
      });
      const worse = board(3);
      const worst = {
        ...worse,
        milestones: worse.milestones.map((m) =>
          m.title === "legacy-0"
            ? { ...m, dueOn: inFuture(-5 * DAY), openIssues: 40, closedIssues: 0 }
            : m
        ),
      };
      const after = await list(mk(worst));
      const back = after.items.filter((i) => i.headline.includes("legacy-0"));
      expect(back).toHaveLength(1);
    });

    it("refuses a group id whose member set changed, pointing at list", async () => {
      const { mk } = shared();
      const first = await list(mk(board(3)));
      const group = first.items.find((i) => i.group !== undefined);
      const outcome = await mk(board(4)).ack({
        projectId: "PVT_1",
        insightId: group?.id as string,
        role: "exec",
        by: "me",
      });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.code).toBe("INSIGHT_NOT_FOUND");
        expect(outcome.nextActions?.[0]?.args).toMatchObject({ action: "list" });
      }
    });

    it("unsnooze with the group id lifts every member's snooze", async () => {
      const { doc, mk } = shared();
      const group = (await list(mk(board(3)))).items.find((i) => i.group !== undefined);
      await mk(board(3)).snooze({
        projectId: "PVT_1",
        insightId: group?.id as string,
        role: "exec",
        by: "me",
        until: inFuture(3 * DAY),
      });
      expect(Object.keys(doc.snoozes)).toHaveLength(3);
      await mk(board(3)).unsnooze({
        projectId: "PVT_1",
        insightId: group?.id as string,
        role: "exec",
      });
      expect(Object.keys(doc.snoozes)).toHaveLength(0);
    });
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

  it("names every member of a folded group, strongest first, so none hides behind '+N similar'", () => {
    // Nine stalled items: the one the reader asks about is the weakest of them.
    const scores: Record<string, number> = {
      "#1": 40,
      "#2": 60,
      "#3": 50,
      "#4": 90,
      "#5": 80,
      "#6": 70,
      "#7": 30,
      "#8": 20,
      "#9": 10,
    };
    const make = (ref: string): Insight =>
      ({
        id: `stalled_item:issue:${ref}`,
        family: "flow_blockers",
        type: "stalled_item",
        severity: "medium",
        score: scores[ref],
        headline: `${ref} in progress but untouched for ${scores[ref]}d`,
        evidence: [],
        subject: { kind: "issue", ref },
        relatedSubjects: [],
        roles: ["pm"],
        next: [{ tool: "manage_issues", args: { ref }, effect: "read", reason: "Read" }],
        firstSeenAt: NOW.toISOString(),
      }) as Insight;

    const folded = collapseSimilar(Object.keys(scores).map(make));

    expect(folded).toHaveLength(1);
    const [row] = folded;
    expect(row?.group?.count).toBe(9);
    expect(row?.headline).toBe("#4 in progress but untouched for 90d (+8 similar)");
    // Strongest first; the lead's own call stays the row's only next call.
    expect(row?.group?.refs).toEqual(["#4", "#5", "#6", "#2", "#3", "#1", "#7", "#8", "#9"]);
    expect(row?.subject.ref).toBe("#4");
    expect(row?.next).toEqual([
      { tool: "manage_issues", args: { ref: "#4" }, effect: "read", reason: "Read" },
    ]);
  });
});
