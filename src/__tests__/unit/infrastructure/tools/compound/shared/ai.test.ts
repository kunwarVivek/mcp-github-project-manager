import { describe, expect, it } from "vitest";
import {
  guarded,
  runGranular,
  writeOutcome,
} from "../../../../../../infrastructure/tools/compound/shared/ai";
import type { ChangeSet } from "../../../../../../services/ai/context/change-set";
import { PRDStoreError } from "../../../../../../services/ai/context/PRDStore";
import { AIServiceError } from "../../../../../../services/ai/context/response-meta";

const changes = (over: Partial<ChangeSet>): ChangeSet => ({
  mode: "applied",
  proposed: [],
  applied: [],
  failures: [],
  ...over,
});

describe("runGranular", () => {
  it("adds the operation's meta to a payload that succeeded", async () => {
    const result = await runGranular("expand_task", async () => ({ subtasks: [1, 2] }));

    expect(result).toMatchObject({
      subtasks: [1, 2],
      meta: { degraded: false, model: null, usage: { inputTokens: 0, outputTokens: 0 } },
    });
  });

  it("turns a failure the granular tool swallowed into a typed ok:false outcome, never a success", async () => {
    const unavailable = await runGranular("expand_task", async () => ({
      success: false,
      error: "Failed to expand task: AI service is not available",
    }));
    const other = await runGranular("create_traceability_matrix", async () => ({
      success: false,
      error: "Failed to create traceability matrix: boom",
    }));

    expect(unavailable).toMatchObject({
      ok: false,
      code: "AI_UNAVAILABLE",
      data: { meta: { degraded: true } },
      failures: [{ target: "expand_task" }],
    });
    expect(other).toMatchObject({ ok: false, code: "ACTION_FAILED" });
  });
});

describe("guarded", () => {
  it("maps typed AI and PRD failures to their stable codes and lets every other error through", async () => {
    const ai = await guarded("x", async () => {
      throw new AIServiceError("AI_CALL_FAILED", "AI call failed: 500");
    });
    const prd = await guarded("prd:7", async () => {
      throw new PRDStoreError("NOT_A_PRD", "Issue #7 is not a PRD");
    });

    expect(ai).toMatchObject({
      ok: false,
      code: "AI_CALL_FAILED",
      data: { meta: { degraded: true } },
    });
    expect(prd).toMatchObject({
      ok: false,
      code: "NOT_A_PRD",
      failures: [{ target: "prd:7", reason: "Issue #7 is not a PRD" }],
    });
    await expect(
      guarded("x", async () => {
        throw new Error("network down");
      })
    ).rejects.toThrow("network down");
  });
});

describe("writeOutcome", () => {
  const failure = { target: "issue:1", reason: "403" };

  it("is ok only when nothing failed", () => {
    expect(
      writeOutcome({ data: 1, changes: [changes({})], succeeded: true, applied: true })
    ).toMatchObject({ ok: true });
  });

  it("distinguishes a write that failed outright from a partial failure", () => {
    const failedWrite = writeOutcome({
      data: 1,
      changes: [changes({ failures: [failure] })],
      succeeded: false,
      applied: true,
    });
    const partial = writeOutcome({
      data: 1,
      changes: [changes({ failures: [failure] })],
      succeeded: true,
      applied: true,
    });
    const unreadable = writeOutcome({
      data: 1,
      failures: [failure],
      succeeded: false,
      applied: false,
    });

    expect(failedWrite.code).toBe("WRITE_FAILED");
    expect(partial.code).toBe("PARTIAL_FAILURE");
    expect(unreadable.code).toBe("ACTION_FAILED");
  });

  it("lists a failure once even when it is reported by the change set and by the service", () => {
    const outcome = writeOutcome({
      data: 1,
      changes: [changes({ failures: [failure] })],
      failures: [failure],
      succeeded: false,
      applied: true,
    });

    expect(outcome.failures).toEqual([failure]);
  });
});
