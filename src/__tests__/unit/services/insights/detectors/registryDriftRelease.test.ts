import { describe, expect, it } from "vitest";
import { effectOf, effectOfCall } from "../../../../../infrastructure/tools/compound/shared/spec";
import { specTools } from "../../../../../infrastructure/tools/compound/tools";
import { DEFAULT_INSIGHT_POLICY, DETECTORS } from "../../../../../services/insights/detectors";
import { healthySnapshot, NOW } from "../snapshotFixture";

describe("registry_drift: an orphan board claim", () => {
  const snapshot = () => {
    const base = healthySnapshot();
    return {
      ...base,
      platform: {
        ...base.platform,
        claimDrift: {
          registryClaims: [{ agentId: "a1", taskId: "50" }],
          boardClaims: [
            { number: 50, claimedBy: "a1" },
            { number: 51, claimedBy: "ghost" },
          ],
        },
      },
    };
  };

  it("offers the call that frees it: a dry-run preview, then release_claim", () => {
    const [insight] = DETECTORS.registry_drift(snapshot(), DEFAULT_INSIGHT_POLICY, NOW);

    const releases = (insight?.next ?? []).filter(
      (call) => (call.args as { action?: string }).action === "release_claim"
    );
    expect(releases.map((call) => call.args)).toEqual([
      { action: "release_claim", taskId: "51", dryRun: true },
      { action: "release_claim", taskId: "51" },
    ]);
    // The advertised effect is the action's declared one (a dry run is a read).
    const declared = effectOf(
      specTools.find((tool) => tool.name === "agent_manage") as (typeof specTools)[number],
      "release_claim"
    );
    expect(declared).toBe("destructive");
    for (const call of releases) {
      expect(call.effect).toBe(effectOfCall(declared ?? "write", call.args));
    }
  });
});
