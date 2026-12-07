import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  actionOutcomeSchema,
  batchOutcome,
  failedOutcome,
  listResultSchema,
  makeListResult,
  NextActionSchema,
  okOutcome,
} from "../../../../domain/contract";

describe("ListResult", () => {
  const schema = listResultSchema(z.number());

  it("a full page with a cursor is hasMore and truncated, and valid", () => {
    const r = makeListResult([1, 2], { nextCursor: "c2", total: 5 });
    expect(r.pageInfo).toEqual({ hasMore: true, nextCursor: "c2" });
    expect(r.truncated).toBe(true);
    expect(schema.safeParse(r).success).toBe(true);
  });

  it("a complete result is neither hasMore nor truncated and defaults to summary", () => {
    const r = makeListResult([1, 2, 3], { total: 3 });
    expect(r.pageInfo).toEqual({ hasMore: false });
    expect(r.truncated).toBe(false);
    expect(r.view).toBe("summary");
  });

  it("a producer cap hit is truncated even without a cursor", () => {
    expect(makeListResult([1], { capped: true }).truncated).toBe(true);
  });

  it("rejects envelopes that lie about completeness", () => {
    const base = { items: [1], truncated: false, view: "summary" as const };
    expect(
      schema.safeParse({ ...base, pageInfo: { hasMore: false, nextCursor: "x" } }).success
    ).toBe(false);
    expect(schema.safeParse({ ...base, total: 9, pageInfo: { hasMore: false } }).success).toBe(
      false
    );
    expect(schema.safeParse({ ...base, total: 0, pageInfo: { hasMore: false } }).success).toBe(
      false
    );
  });
});

describe("ActionOutcome", () => {
  const schema = actionOutcomeSchema(z.object({ n: z.number() }));
  const next = {
    tool: "manage_issues",
    args: { action: "get", issueNumber: 1 },
    effect: "read",
    reason: "inspect",
  };

  it("ok:false requires a code; ok:true forbids one", () => {
    expect(schema.safeParse({ ok: false, nextActions: [] }).success).toBe(false);
    expect(schema.safeParse({ ok: true, code: "X", nextActions: [] }).success).toBe(false);
    expect(schema.safeParse(failedOutcome("NOT_OWNER")).success).toBe(true);
    expect(schema.safeParse(okOutcome({ n: 1 })).success).toBe(true);
  });

  it("a batch with any failure is not ok and names every failed target", () => {
    const r = batchOutcome(["#1", "#2"], [{ target: "#3", reason: "wrong project" }]);
    expect(r.ok).toBe(false);
    expect(r.code).toBe("PARTIAL_FAILURE");
    expect(r.failures).toHaveLength(1);
    expect(batchOutcome(["#1"], []).ok).toBe(true);
  });

  it("next actions need an effect and a reason", () => {
    expect(NextActionSchema.safeParse(next).success).toBe(true);
    expect(NextActionSchema.safeParse({ ...next, reason: "" }).success).toBe(false);
    expect(NextActionSchema.safeParse({ ...next, effect: "maybe" }).success).toBe(false);
  });
});
