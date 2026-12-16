import { describe, expect, it } from "vitest";
import {
  type AuditLogReader,
  type AuditLogRecord,
  AuditSummaryService,
  classifyAuditRecord,
} from "../../../../services/ops/AuditSummaryService";

function record(over: Partial<AuditLogRecord> & { n?: number }): AuditLogRecord {
  return {
    ts: `2026-12-1${over.n ?? 5}T10:00:00.000Z`,
    actor: "alice",
    tool: "manage_issues",
    action: "create",
    outcome: "success",
    ...over,
  };
}

/** Newest-first reader that honours limit and cursor (cursor = index). */
function reader(records: AuditLogRecord[]): AuditLogReader & { calls: number } {
  const log = {
    enabled: true,
    calls: 0,
    async query(q: { limit?: number; cursor?: string }) {
      log.calls++;
      const start = q.cursor ? Number(q.cursor) : 0;
      const limit = q.limit ?? 50;
      const page = records.slice(start, start + limit);
      const next = start + limit < records.length ? String(start + limit) : undefined;
      return { records: page, ...(next ? { nextCursor: next } : {}) };
    },
  };
  return log;
}

describe("classifyAuditRecord", () => {
  it("reads PolicyDenied as a refusal and a leading code as the error code", () => {
    expect(
      classifyAuditRecord(record({ outcome: "error", error: "PolicyDenied: read-only" }))
    ).toMatchObject({
      outcome: "refused",
      code: "PolicyDenied",
    });
    expect(
      classifyAuditRecord(record({ outcome: "error", error: "RateLimited: slow down" }))
    ).toMatchObject({ outcome: "error", code: "RateLimited" });
    expect(classifyAuditRecord(record({ outcome: "error", error: "boom" }))).toMatchObject({
      outcome: "error",
      code: "Error",
    });
    expect(classifyAuditRecord(record({})).outcome).toBe("ok");
  });
});

describe("classifyAuditRecord on the shapes the audit writer stores", () => {
  const classify = (error: string) => classifyAuditRecord(record({ outcome: "error", error }));

  it("reads a gate refusal, a bare typed refusal code and a thrown message", () => {
    // ToolDispatcher.policyGate / principalGate write `PolicyDenied: <reason>`.
    expect(classify("PolicyDenied: read-only mode refuses manage_issues.create")).toMatchObject({
      outcome: "refused",
      code: "PolicyDenied",
    });
    // trackMutation's failureOf writes the bare `ActionOutcome.code`.
    expect(classify("MILESTONE_HAS_OPEN_ITEMS")).toMatchObject({
      outcome: "error",
      code: "MILESTONE_HAS_OPEN_ITEMS",
    });
    expect(classify("PolicyDenied")).toMatchObject({ outcome: "refused", code: "PolicyDenied" });
    // A thrown error writes its free-text message.
    expect(classify("socket hang up while calling GitHub")).toMatchObject({
      outcome: "error",
      code: "Error",
    });
  });

  it("groups a log of those records by the real codes", async () => {
    const log = reader([
      record({ n: 6, outcome: "error", error: "MILESTONE_HAS_OPEN_ITEMS" }),
      record({ n: 5, outcome: "error", error: "MILESTONE_HAS_OPEN_ITEMS" }),
      record({ n: 4, outcome: "error", error: "PolicyDenied: read-only" }),
      record({ n: 3, outcome: "error", error: "socket hang up" }),
    ]);
    const summary = await new AuditSummaryService(log).summarize();
    expect(JSON.stringify(summary)).toContain("MILESTONE_HAS_OPEN_ITEMS");
    expect(JSON.stringify(summary)).not.toMatch(/"code":"Error".*MILESTONE/);
  });
});

describe("AuditSummaryService", () => {
  const fixture = [
    record({
      n: 6,
      actor: "bob",
      tool: "manage_prs",
      action: "merge",
      outcome: "error",
      error: "PolicyDenied: deny",
    }),
    record({
      n: 5,
      actor: "bob",
      tool: "manage_prs",
      action: "merge",
      outcome: "error",
      error: "PolicyDenied: deny",
    }),
    record({ n: 4, actor: "alice", outcome: "error", error: "GitHubError: 502" }),
    record({ n: 3, actor: "alice" }),
    record({ n: 2, actor: "alice", tool: "manage_prs", action: "create" }),
  ];

  it("tallies actors, tools, refusals and errors over the whole log", async () => {
    const service = new AuditSummaryService(
      reader(fixture),
      () => new Date("2026-12-16T00:00:00.000Z")
    );
    const summary = await service.summarize();
    expect(summary.total).toBe(5);
    expect(summary.byActor).toEqual([
      { key: "alice", count: 3 },
      { key: "bob", count: 2 },
    ]);
    expect(summary.byTool).toEqual([
      { key: "manage_prs", count: 3 },
      { key: "manage_issues", count: 2 },
    ]);
    expect(summary.refusals).toEqual([{ key: "manage_prs.merge: PolicyDenied", count: 2 }]);
    expect(summary.errors).toEqual([{ key: "manage_issues.create: GitHubError", count: 1 }]);
    expect(summary.window).toEqual({
      from: "2026-12-12T10:00:00.000Z",
      to: "2026-12-16T00:00:00.000Z",
    });
  });

  it("pages through the log and starts a capped window at the oldest record read", async () => {
    const log = reader(fixture);
    const summary = await new AuditSummaryService(
      log,
      () => new Date("2026-12-16T00:00:00.000Z")
    ).summarize({ limit: 3 });
    expect(summary.total).toBe(3);
    expect(summary.window.from).toBe("2026-12-14T10:00:00.000Z");
  });

  it("uses the requested window bounds when given", async () => {
    const summary = await new AuditSummaryService(reader([])).summarize({
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-02T00:00:00.000Z",
    });
    expect(summary).toMatchObject({
      total: 0,
      window: { from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z" },
    });
  });
});
