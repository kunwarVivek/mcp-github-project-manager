import { describe, expect, it } from "vitest";
import type { Agent } from "../../../domain/agent-orchestration-types";
import {
  agentLineage,
  agentStatusAfterReclaim,
  agentStatusAfterTaskEnds,
  agentStatusForBudget,
  budgetIsSpent,
  canTransition,
  checkoutRefusal,
  claimStateOf,
  claimTransition,
  isOrphanClaim,
  reclaimable,
  selfReviewRefusal,
} from "../../../domain/claim-state-machine";

const spent = {
  totalTokens: 100,
  meteredTokens: 100,
  reportedTokens: 0,
  usedTokens: 100,
  warningFraction: 0.8,
  hardStop: true,
};
const fresh = {
  totalTokens: 100,
  meteredTokens: 0,
  reportedTokens: 0,
  usedTokens: 0,
  warningFraction: 0.8,
  hardStop: true,
};

function agent(id: string, over: Partial<Agent> = {}): Agent {
  return {
    id,
    name: id,
    role: "engineer",
    runtime: "claude-code",
    capabilities: [],
    status: "idle",
    registeredAt: "2026-01-01T00:00:00Z",
    ...over,
  };
}

describe("claim state machine", () => {
  it("walks the happy path: checkout, submit, approve", () => {
    expect(claimTransition("unclaimed", "checkout")).toBe("in_progress");
    expect(claimTransition("in_progress", "submit")).toBe("review");
    expect(claimTransition("review", "approve")).toBe("completed");
  });

  it("returns a rejected review to the pool and a reclaimed claim to unclaimed", () => {
    expect(claimTransition("review", "reject")).toBe("unclaimed");
    expect(claimTransition("in_progress", "reclaim")).toBe("unclaimed");
  });

  it.each([
    ["unclaimed", "approve"],
    ["unclaimed", "submit"],
    ["completed", "checkout"],

    ["in_progress", "approve"],
  ] as const)("refuses %s + %s", (from, event) => {
    expect(canTransition(from, event)).toBe(false);
  });

  it("treats an absent or unknown board status as unclaimed", () => {
    expect(claimStateOf(undefined)).toBe("unclaimed");
    expect(claimStateOf("nonsense")).toBe("unclaimed");
    expect(claimStateOf("review")).toBe("review");
  });
});

describe("budget and status rules", () => {
  it("never overwrites needs_review with budget exhaustion (AG-05)", () => {
    expect(agentStatusForBudget({ status: "needs_review" }, spent)).toBe("needs_review");
  });

  it("marks a spent hard stop exhausted and frees a raised one", () => {
    expect(agentStatusForBudget({ status: "working" }, spent)).toBe("budget_exhausted");
    expect(agentStatusForBudget({ status: "budget_exhausted" }, fresh)).not.toBe(
      "budget_exhausted"
    );
  });

  it("a soft stop is never spent", () => {
    expect(budgetIsSpent({ ...spent, hardStop: false })).toBe(false);
  });

  it("a finished or reclaimed task keeps an exhausted agent exhausted (AG-04)", () => {
    expect(agentStatusAfterTaskEnds({ status: "needs_review", budget: spent })).toBe(
      "budget_exhausted"
    );
    expect(agentStatusAfterTaskEnds({ status: "budget_exhausted", budget: fresh })).toBe(
      "budget_exhausted"
    );
    expect(agentStatusAfterReclaim({ status: "working", budget: spent })).toBe("budget_exhausted");
    expect(agentStatusAfterReclaim({ status: "working", budget: fresh })).toBe("offline");
  });

  it("checkout is refused inside the commit when held or exhausted (AG-03/04)", () => {
    expect(checkoutRefusal(agent("a", { currentTaskId: "1" }), "2")?.code).toBe(
      "TASK_ALREADY_HELD"
    );
    expect(checkoutRefusal(agent("a", { budget: spent }), "2")?.code).toBe("BUDGET_EXHAUSTED");
    expect(checkoutRefusal(agent("a", { currentTaskId: "2" }), "2")).toBeUndefined();
  });
});

describe("review and reclaim guards", () => {
  const tree = [
    agent("root"),
    agent("child", { parentAgentId: "root" }),
    agent("grand", { parentAgentId: "child" }),
    agent("peer"),
  ];

  it("the lineage is the agent, its ancestors and its descendants", () => {
    expect([...agentLineage("child", tree)].sort()).toEqual(["child", "grand", "root"]);
  });

  it.each(["root", "child", "grand"])(
    "%s cannot review work submitted by its tree (AG-07)",
    (reviewer) => {
      expect(selfReviewRefusal(reviewer, ["child"], tree, "7")?.code).toBe("SELF_REVIEW");
    }
  );

  it("an agent outside the tree may review", () => {
    expect(selfReviewRefusal("peer", ["child"], tree, "7")).toBeUndefined();
  });

  it("a claim whose holder points at another task, or is gone, is an orphan (AG-01)", () => {
    expect(isOrphanClaim({ issueNumber: 7 }, undefined)).toBe(true);
    expect(isOrphanClaim({ issueNumber: 7 }, { currentTaskId: "8" })).toBe(true);
    expect(isOrphanClaim({ issueNumber: 7 }, { currentTaskId: "7" })).toBe(false);
  });

  it("a task in review is never reclaimable", () => {
    expect(reclaimable({ status: "needs_review", currentTaskId: "7" })).toBe(false);
    expect(reclaimable({ status: "working", currentTaskId: "7" })).toBe(true);
    expect(reclaimable({ status: "idle" })).toBe(false);
  });
});
