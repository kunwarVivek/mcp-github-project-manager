import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ListResult, listResultViolations } from "../../../../../../domain/contract";
import { OpsPolicyStore } from "../../../../../../infrastructure/agent/OpsPolicyStore";
import {
  createMutationAuditLog,
  type MutationAuditLog,
  type MutationAuditRecord,
} from "../../../../../../infrastructure/observability/MutationAuditLog";
import { executeSystem } from "../../../../../../infrastructure/tools/compound/tools/system/executor";
import { systemTool } from "../../../../../../infrastructure/tools/compound/tools/system/schema";
import { FakeGitHub } from "../../../../../helpers/FakeGitHub";

const runtime = vi.hoisted(() => ({
  audit: undefined as unknown,
  doctor: undefined as unknown,
  policy: undefined as unknown,
}));
vi.mock("../../../../../../infrastructure/tools/compound/shared/runtime", () => ({
  getAuditLog: () => runtime.audit,
  getDoctorService: () => runtime.doctor,
  getOpsPolicyProvider: () => runtime.policy,
}));
vi.mock("../../../../../../env", async (importActual) => ({
  ...(await importActual<object>()),
  MCP_READ_ONLY: true,
  MCP_DENY_ACTIONS: "manage_prs.merge,manage_releases.*",
}));

let dir: string;
let audit: MutationAuditLog;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "system-audit-"));
  audit = createMutationAuditLog({ enabled: true, path: join(dir, "audit.jsonl") });
  runtime.audit = audit;
  const github = new FakeGitHub();
  github.seedRegistry([]);
  runtime.policy = new OpsPolicyStore(github.asFactory(), { sleep: async () => {} });
});
afterEach(async () => {
  await audit.close();
  await rm(dir, { recursive: true, force: true });
});

function record(n: number, over: Partial<Parameters<MutationAuditLog["recordMutation"]>[0]> = {}) {
  audit.recordMutation({
    tool: "manage_issues",
    action: "create",
    target: `issue:${n}`,
    outcome: "success",
    durationMs: 3,
    args: { title: `t${n}`, note: `ghp_${"a".repeat(36)}` },
    actor: "agent-1",
    ...over,
  });
}

const query = (over: Record<string, unknown> = {}) =>
  executeSystem({ action: "audit_query", limit: 50, view: "summary", ...over } as never) as Promise<
    ListResult<MutationAuditRecord>
  >;

describe("system audit_query", () => {
  it("pages through every recorded mutation newest first, exactly once", async () => {
    for (let n = 1; n <= 5; n++) {
      record(n);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const targets: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await query({ limit: 2, cursor });
      expect(listResultViolations(page)).toEqual([]);
      targets.push(...page.items.map((r) => r.target));
      cursor = page.pageInfo.nextCursor;
    } while (cursor);

    expect(targets).toEqual(["issue:5", "issue:4", "issue:3", "issue:2", "issue:1"]);
  });

  it("filters by outcome so an operator can list only what failed", async () => {
    record(1);
    record(2, { outcome: "error", error: "PolicyDenied: read-only mode", actor: "agent-2" });

    const failed = await query({ outcome: "error" });

    expect(failed.items.map((r) => r.target)).toEqual(["issue:2"]);
    expect(failed.items[0]).toMatchObject({ actor: "agent-2", error: expect.any(String) });
    expect((await query({ actor: "agent-1" })).items.map((r) => r.target)).toEqual(["issue:1"]);
  });

  it("shows a curated record by default and the full redacted record in detail", async () => {
    record(1);

    const summary = (await query()).items[0] as unknown as Record<string, unknown>;
    expect(summary.args).toBeUndefined();
    const detail = (await query({ view: "detail" })).items[0] as MutationAuditRecord;
    expect(JSON.stringify(detail.args)).not.toContain("a".repeat(36));
    expect(detail.correlationId).toBeDefined();
  });

  it("says the audit log is off instead of answering with an empty list", async () => {
    runtime.audit = createMutationAuditLog({ enabled: false });

    await expect(query()).rejects.toThrow(/AUDIT_LOG_ENABLED/);
  });

  it("rejects a forged cursor", async () => {
    record(1);
    await expect(query({ cursor: "nonsense" })).rejects.toThrow(/cursor/i);
  });
});

describe("system policy", () => {
  it("reports what the server refuses and the stale thresholds in force", async () => {
    const policy = (await executeSystem({ action: "policy" } as never)) as {
      actions: { readOnly: boolean; deny: string[] };
      stale: { insightsAndBriefs: { defaultMinutes: number }; reclaim: { afterMinutes: number } };
    };

    expect(policy.actions.readOnly).toBe(true);
    expect(policy.actions.deny).toEqual(["manage_prs.merge", "manage_releases.*"]);
    expect(policy.stale.insightsAndBriefs.defaultMinutes).toBe(30);
    expect(policy.stale.reclaim.afterMinutes).toBe(30);
  });

  it("update_policy returns the effective policy and the next policy read shows it", async () => {
    const outcome = (await executeSystem({
      action: "update_policy",
      stale: { defaultMinutes: 90, perRole: { reviewer: 240 } },
      workLoop: { requireLinkedPr: false },
    } as never)) as {
      ok: boolean;
      data: {
        stale: { insightsAndBriefs: { defaultMinutes: number; perRole: Record<string, number> } };
        team: { workLoop: { requireReview: boolean; requireLinkedPr: boolean } };
      };
    };
    expect(outcome.ok).toBe(true);
    expect(outcome.data.stale.insightsAndBriefs).toEqual({
      defaultMinutes: 90,
      perRole: { reviewer: 240 },
    });
    expect(outcome.data.team.workLoop).toEqual({ requireReview: true, requireLinkedPr: false });

    const read = (await executeSystem({ action: "policy" } as never)) as typeof outcome.data;
    expect(read.stale.insightsAndBriefs.defaultMinutes).toBe(90);
    expect(read.team.workLoop.requireLinkedPr).toBe(false);
  });

  it("update_policy refuses an empty or invalid patch, naming the field, and changes nothing", async () => {
    await expect(executeSystem({ action: "update_policy" } as never)).rejects.toThrow(
      /changes nothing/
    );
    await expect(
      executeSystem({ action: "update_policy", stale: { defaultMinutes: -1 } } as never)
    ).rejects.toThrow(/stale\.defaultMinutes/);
    const read = (await executeSystem({ action: "policy" } as never)) as {
      stale: { insightsAndBriefs: { defaultMinutes: number } };
    };
    expect(read.stale.insightsAndBriefs.defaultMinutes).toBe(30);
  });
});

describe("system doctor", () => {
  it("runs the doctor for the given project", async () => {
    const run = vi.fn(async () => ({ status: "ok", findings: [] }));
    runtime.doctor = { run };

    const report = await executeSystem({ action: "doctor", projectId: "PVT_9" } as never);

    expect(run).toHaveBeenCalledWith({ projectId: "PVT_9" });
    expect(report).toMatchObject({ status: "ok" });
  });
});

describe("system input contract", () => {
  it("declares effects and no longer offers setup_project_fields (agent_manage.setup_fields is its one home)", () => {
    expect(
      systemTool.schema.safeParse({ action: "setup_project_fields", projectId: "PVT_1" }).success
    ).toBe(false);
    const effects = Object.fromEntries(systemTool.specs.map((s) => [s.name, s.effect]));
    expect(effects).toEqual({
      health_check: "read",
      doctor: "read",
      audit_query: "read",
      policy: "read",
      update_policy: "write",
    });
  });
});
