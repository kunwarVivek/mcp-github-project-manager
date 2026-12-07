import { beforeEach, describe, expect, it } from "vitest";
import { AgentStore } from "../../../infrastructure/agent/AgentStore";
import type { IssueClaim } from "../../../infrastructure/agent/IssueClaimStore";
import { FakeGitHub } from "../../helpers/FakeGitHub";

/**
 * Issue claims live in `claims.json` on the registry branch, committed with a
 * blob-sha compare-and-swap, so two processes that both saw an issue free can
 * never both take it.
 */

const instantly = async (): Promise<void> => {};

function claim(agentId: string, issueNumber = 7): IssueClaim {
  return { issueNumber, agentId, claimedAt: "2026-01-01T00:00:00Z", kind: "work" };
}

describe("issue claims on the registry branch", () => {
  let github: FakeGitHub;

  beforeEach(() => {
    github = new FakeGitHub();
    github.seedRegistry([]);
  });

  it("gives an issue to exactly one of two stores that raced for it", async () => {
    const first = new AgentStore(github.asFactory(), { sleep: instantly });
    const second = new AgentStore(github.asFactory(), { sleep: instantly });

    github.pauseWrites();
    const a = first.acquireIssueClaim(claim("a"));
    await github.waitForPendingWrites(1);
    const b = second.acquireIssueClaim(claim("b"));
    await github.waitForPendingWrites(2);
    github.releaseWrites();
    const [resultA, resultB] = await Promise.all([a, b]);

    expect([resultA.acquired, resultB.acquired].sort()).toEqual([false, true]);
    const loser = resultA.acquired ? resultB : resultA;
    expect(loser.acquired === false && loser.holder.agentId).toBe(resultA.acquired ? "a" : "b");
    expect((await first.listIssueClaims()).map((c) => c.agentId)).toEqual([
      resultA.acquired ? "a" : "b",
    ]);
  });

  it("lets the holder re-acquire but not release a claim it does not hold", async () => {
    const store = new AgentStore(github.asFactory(), { sleep: instantly });
    await store.acquireIssueClaim(claim("a"));

    expect((await store.acquireIssueClaim(claim("a"))).acquired).toBe(true);
    expect(await store.releaseIssueClaim(7, ["b"])).toBeUndefined();
    expect((await store.getIssueClaim(7))?.agentId).toBe("a");

    expect((await store.releaseIssueClaim(7, ["a"]))?.agentId).toBe("a");
    expect(await store.getIssueClaim(7)).toBeUndefined();
  });

  it("keeps claims of different issues independent", async () => {
    const store = new AgentStore(github.asFactory(), { sleep: instantly });
    await store.acquireIssueClaim(claim("a", 7));
    await store.acquireIssueClaim(claim("b", 8));

    await store.releaseIssueClaim(7);

    expect((await store.listIssueClaims()).map((c) => [c.issueNumber, c.agentId])).toEqual([
      [8, "b"],
    ]);
  });
});
