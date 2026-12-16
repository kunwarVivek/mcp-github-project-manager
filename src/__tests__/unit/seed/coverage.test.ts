import { describe, expect, it } from "vitest";
import type { CallRecord } from "../../../../scripts/seed/runtime/client";
import {
  type CoverageReport,
  computeCoverage,
  coverageFails,
} from "../../../../scripts/seed/runtime/coverage";

const call = (tool: string, action: string, errorCode?: string): CallRecord => ({
  ts: "2026-01-01T00:00:00Z",
  domain: "d",
  tool,
  action,
  ms: 1,
  bytes: 1,
  isError: errorCode !== undefined,
  ...(errorCode ? { errorCode } : {}),
});

const published = ["manage_issues/create", "manage_events/replay", "manage_workflows/cancel_run"];

describe("seed action coverage", () => {
  it("lists published actions no call reached; a typed refusal still counts as called", () => {
    const report = computeCoverage(
      published,
      [
        call("manage_issues", "create"),
        call("manage_workflows", "cancel_run", "RUN_NOT_CANCELLABLE"),
      ],
      true,
      {}
    );
    expect(report.uncalled).toEqual(["manage_events/replay"]);
    expect(report.called).toBe(2);
  });

  it("does not count a transport failure as a call", () => {
    const report = computeCoverage(
      published,
      [call("manage_events", "replay", "transport")],
      true,
      {}
    );
    expect(report.uncalled).toContain("manage_events/replay");
  });

  it("exempts an allow-listed action and flags an allowance that is called or unpublished", () => {
    const report = computeCoverage(published, [call("manage_issues", "create")], true, {
      "manage_events/replay": "needs a webhook",
      "manage_issues/create": "called anyway",
      "gone/action": "no longer published",
    });
    expect(report.uncalled).toEqual(["manage_workflows/cancel_run"]);
    expect(report.allowed).toEqual([{ action: "manage_events/replay", reason: "needs a webhook" }]);
    expect(report.staleAllowances.sort()).toEqual(["gone/action", "manage_issues/create"]);
  });

  it("reports uncalled AI-tool actions as not covered, not uncalled, when no model is configured", () => {
    const ai = [...published, "ai_plan/assess_risk"];
    const off = computeCoverage(ai, [], false, {});
    expect(off.notCovered).toEqual([{ action: "ai_plan/assess_risk", reason: "ai-off" }]);
    expect(off.uncalled).toEqual(published);
    const on = computeCoverage(ai, [], true, {});
    expect(on.notCovered).toEqual([]);
    expect(on.uncalled).toContain("ai_plan/assess_risk");
  });

  it("fails the gate only when enforced", () => {
    const base = computeCoverage(published, [], true, {});
    const enforced: CoverageReport = { ...base, enforced: true };
    expect(coverageFails(enforced)).toBe(true);
    expect(
      coverageFails({ ...enforced, enforced: false, notEnforced: "a domain did not pass" })
    ).toBe(false);
    const complete = computeCoverage(
      published,
      published.map((p) => call(p.split("/")[0], p.split("/")[1])),
      true,
      {}
    );
    expect(coverageFails({ ...complete, enforced: true })).toBe(false);
  });
});
