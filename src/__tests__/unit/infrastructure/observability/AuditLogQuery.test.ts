import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InvalidAuditQueryError } from "../../../../infrastructure/observability/AuditLogQuery";
import { createMutationAuditLog } from "../../../../infrastructure/observability/MutationAuditLog";

describe("MutationAuditLog.query", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "audit-q-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("filters by actor, tool, action and outcome, newest first", async () => {
    const log = createMutationAuditLog({ enabled: true, path: join(dir, "m.jsonl") });
    const base = { target: "t", durationMs: 1 };
    log.recordMutation({
      ...base,
      tool: "manage_issues",
      action: "create",
      outcome: "success",
      actor: "a1",
    });
    log.recordMutation({
      ...base,
      tool: "manage_prs",
      action: "merge",
      outcome: "error",
      actor: "a2",
    });
    log.recordMutation({
      ...base,
      tool: "manage_issues",
      action: "update",
      outcome: "success",
      actor: "a2",
    });

    expect((await log.query({ actor: "a2" })).records.map((r) => r.action)).toEqual([
      "update",
      "merge",
    ]);
    expect((await log.query({ tool: "manage_issues", action: "create" })).records).toHaveLength(1);
    expect((await log.query({ outcome: "error" })).records[0].tool).toBe("manage_prs");
  });

  it("pages with a cursor without skipping or repeating records, even with identical timestamps", async () => {
    const path = join(dir, "m.jsonl");
    const log = createMutationAuditLog({ enabled: true, path });
    for (let i = 0; i < 7; i++) {
      log.recordMutation({
        tool: "t",
        action: `a${i}`,
        target: "x",
        outcome: "success",
        durationMs: 1,
        actor: i % 2 ? "odd" : "even",
      });
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await log.query({ limit: 3, cursor });
      seen.push(...page.records.map((r) => r.action));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(["a6", "a5", "a4", "a3", "a2", "a1", "a0"]);

    const filtered: string[] = [];
    cursor = undefined;
    do {
      const page = await log.query({ actor: "even", limit: 2, cursor });
      filtered.push(...page.records.map((r) => r.action));
      cursor = page.nextCursor;
    } while (cursor);
    expect(filtered).toEqual(["a6", "a4", "a2", "a0"]);
  });

  it("applies since/until and reads rotated files", async () => {
    const path = join(dir, "m.jsonl");
    const log = createMutationAuditLog({ enabled: true, path, maxBytes: 300, keep: 10 });
    for (let i = 0; i < 6; i++) {
      log.recordMutation({
        tool: "t",
        action: `a${i}`,
        target: "x",
        outcome: "success",
        durationMs: 1,
      });
      await log.flush();
    }
    const all = await log.query({});
    expect(all.records.map((r) => r.action)).toEqual(["a5", "a4", "a3", "a2", "a1", "a0"]);
    const future = new Date(Date.now() + 60_000).toISOString();
    expect((await log.query({ since: future })).records).toEqual([]);
    expect((await log.query({ until: new Date(0).toISOString() })).records).toEqual([]);
  });

  it("rejects a malformed cursor or timestamp with a clear error", async () => {
    const log = createMutationAuditLog({ enabled: true, path: join(dir, "m.jsonl") });
    log.recordMutation({ tool: "t", action: "a", target: "x", outcome: "success", durationMs: 1 });
    await expect(log.query({ cursor: "garbage" })).rejects.toBeInstanceOf(InvalidAuditQueryError);
    await expect(log.query({ since: "yesterday" })).rejects.toBeInstanceOf(InvalidAuditQueryError);
  });

  it("returns nothing when the log is disabled", async () => {
    expect((await createMutationAuditLog({ enabled: false }).query({})).records).toEqual([]);
  });
});
