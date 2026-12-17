import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDoctorCli } from "../../../../../../cli/doctor-cli";
import { type ListResult, listResultViolations } from "../../../../../../domain/contract";
import { OpsPolicyStore } from "../../../../../../infrastructure/agent/OpsPolicyStore";
import {
  createMutationAuditLog,
  type MutationAuditLog,
  type MutationAuditRecord,
} from "../../../../../../infrastructure/observability/MutationAuditLog";
import { executeSystem } from "../../../../../../infrastructure/tools/compound/tools/system/executor";
import { systemTool } from "../../../../../../infrastructure/tools/compound/tools/system/schema";
import { AuditSummaryService } from "../../../../../../services/ops/AuditSummaryService";
import type { DoctorFinding, DoctorReport } from "../../../../../../services/ops/DoctorService";
import {
  type SetupContext,
  SetupReadinessService,
} from "../../../../../../services/ops/SetupReadinessService";
import { FakeGitHub } from "../../../../../helpers/FakeGitHub";

const runtime = vi.hoisted(() => ({
  audit: undefined as unknown,
  doctor: undefined as unknown,
  readiness: undefined as unknown,
  policy: undefined as unknown,
}));
vi.mock("../../../../../../infrastructure/tools/compound/shared/runtime", () => ({
  getAuditLog: () => runtime.audit,
  getAuditSummaryService: () => new AuditSummaryService(runtime.audit as MutationAuditLog),
  getDoctorService: () => runtime.doctor,
  getSetupReadinessService: () => runtime.readiness,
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
    expect(outcome.data.team.workLoop).toEqual({
      requireReview: true,
      requireLinkedPr: false,
      reviewerRoleRequired: false,
    });

    const read = (await executeSystem({ action: "policy" } as never)) as typeof outcome.data;
    expect(read.stale.insightsAndBriefs.defaultMinutes).toBe(90);
    expect(read.team.workLoop.requireLinkedPr).toBe(false);
  });

  it("update_policy refuses an empty or invalid patch with POLICY_INVALID, naming the field, and changes nothing", async () => {
    const empty = (await executeSystem({ action: "update_policy" } as never)) as {
      ok: boolean;
      code: string;
      state: { message: string; hint: string };
    };
    expect(empty).toMatchObject({ ok: false, code: "POLICY_INVALID" });
    expect(empty.state.message).toMatch(/changes nothing/);
    expect(empty.state.hint).toBeTruthy();
    const invalid = (await executeSystem({
      action: "update_policy",
      stale: { defaultMinutes: -1 },
    } as never)) as typeof empty;
    expect(invalid).toMatchObject({ ok: false, code: "POLICY_INVALID" });
    expect(invalid.state.message).toMatch(/stale\.defaultMinutes/);
    const read = (await executeSystem({ action: "policy" } as never)) as {
      stale: { insightsAndBriefs: { defaultMinutes: number } };
    };
    expect(read.stale.insightsAndBriefs.defaultMinutes).toBe(30);
  });

  it("update_policy sets insight thresholds per key, the policy read reports them, and an unknown key is refused listing the valid ones", async () => {
    type Report = {
      team: { insightThresholds: { effective: Record<string, number>; overridden: string[] } };
    };
    const set = (await executeSystem({
      action: "update_policy",
      insights: { thresholds: { stalledItemDays: 0.5 } },
    } as never)) as { ok: boolean; data: Report };
    expect(set.ok).toBe(true);
    expect(set.data.team.insightThresholds.overridden).toEqual(["stalledItemDays"]);

    const read = (await executeSystem({ action: "policy" } as never)) as Report;
    expect(read.team.insightThresholds.effective.stalledItemDays).toBe(0.5);

    const refused = (await executeSystem({
      action: "update_policy",
      insights: { thresholds: { stalledItemHours: 1 } },
    } as never)) as { ok: boolean; code: string; state: { message: string; hint: string } };
    expect(refused).toMatchObject({ ok: false, code: "POLICY_INVALID" });
    expect(refused.state.message).toMatch(/stalledItemHours/);
    expect(refused.state.hint).toMatch(/stalledItemDays/);
  });
});

const context = (projectId?: string): SetupContext => ({
  projectId,
  eventsEnabled: true,
  dashboardEnabled: true,
  dashboardUiBuilt: true,
  mcpHttpEnabled: true,
  inboundAuth: "token",
  allowUnauthenticated: false,
});

/** A doctor that reports what the real one does: no project id -> a warning; read-only -> an info. */
function fakeDoctor(options: { readOnly: boolean }) {
  return {
    run: vi.fn(async ({ projectId }: { projectId?: string } = {}): Promise<DoctorReport> => {
      const findings: DoctorFinding[] = [];
      if (projectId === undefined) {
        findings.push({
          id: "project-fields.id-missing",
          severity: "warning",
          area: "project-fields",
          message: "No project id.",
          fix: { reason: "Pick a project.", env: { name: "PROJECT_ID" } },
        });
      }
      if (options.readOnly) {
        findings.push({
          id: "policy.read-only",
          severity: "info",
          area: "policy",
          message: "Read-only mode is on.",
          fix: { reason: "Allow writes.", env: { name: "MCP_READ_ONLY", value: "false" } },
        });
      }
      return { status: "ok", findings } as unknown as DoctorReport;
    }),
  };
}

const capabilityOf = (readiness: unknown, name: string) =>
  (
    readiness as {
      capabilities: Array<{
        capability: string;
        status: string;
        findingIds: string[];
        fix?: string;
      }>;
    }
  ).capabilities.find((c) => c.capability === name);

describe("system setup_readiness", () => {
  it("evaluates the server's configured project when no projectId is passed", async () => {
    const doctor = fakeDoctor({ readOnly: false });
    runtime.readiness = new SetupReadinessService({ doctor, context: () => context("PVT_cfg") });

    const readiness = await executeSystem({ action: "setup_readiness" } as never);

    expect(doctor.run).toHaveBeenCalledWith({ projectId: "PVT_cfg" });
    const worker = capabilityOf(readiness, "worker_loop");
    expect(worker?.findingIds).not.toContain("project-fields.id-missing");
    expect(worker?.status).toBe("ready");
  });

  it("names MCP_READ_ONLY first when read-only policy blocks a capability", async () => {
    runtime.readiness = new SetupReadinessService({
      doctor: fakeDoctor({ readOnly: true }),
      context: () => context(undefined),
    });

    const readiness = await executeSystem({ action: "setup_readiness" } as never);

    for (const name of ["worker_loop", "review_gate"]) {
      const capability = capabilityOf(readiness, name);
      expect(capability?.status).toBe("unavailable");
      expect(capability?.fix).toMatch(/^Allow writes/);
      expect(capability?.fix).toContain("MCP_READ_ONLY");
    }
    expect(capabilityOf(readiness, "worker_loop")?.fix).toContain("PROJECT_ID");
  });

  it("gives the CLI and the tool the same capability statuses for one environment", async () => {
    const service = new SetupReadinessService({
      doctor: fakeDoctor({ readOnly: true }),
      context: () => context("PVT_cfg"),
    });
    runtime.readiness = service;
    const out: string[] = [];

    await runDoctorCli(["--json"], {
      io: { stdout: (t: string) => out.push(t), stderr: () => {} },
      loadRuntime: async () => ({
        run: (options) => service.run(options),
        readiness: (report) => service.fromReport(report),
      }),
    });
    const cli = JSON.parse(out.join("")).readiness;
    const tool = await executeSystem({ action: "setup_readiness" } as never);

    expect(cli).toEqual(JSON.parse(JSON.stringify(tool)));
  });
});

describe("system doctor", () => {
  it("runs the doctor for the given project", async () => {
    // Only the call arguments matter here; the report's per-area checks are irrelevant.
    const emptyReport = { status: "ok", findings: [] } as unknown as DoctorReport;
    const run = vi.fn(async () => emptyReport);
    runtime.readiness = new SetupReadinessService({
      doctor: { run },
      context: () => context(undefined),
    });

    const report = await executeSystem({ action: "doctor", projectId: "PVT_9" } as never);

    expect(run).toHaveBeenCalledWith({ projectId: "PVT_9" });
    expect(report).toMatchObject({ status: "ok" });
  });
});

describe("system audit_summary", () => {
  it("counts the recorded mutations by actor and ranks the refusals", async () => {
    record(1, { actor: "agent-1" });
    record(2, { actor: "agent-1" });
    record(3, { actor: "agent-2", outcome: "error", error: "PolicyDenied: read-only" });
    await audit.close();
    audit = createMutationAuditLog({ enabled: true, path: join(dir, "audit.jsonl") });
    runtime.audit = audit;

    const summary = (await executeSystem({ action: "audit_summary" } as never)) as {
      byActor: Array<{ key: string; count: number }>;
      refusals: Array<{ key: string; count: number }>;
    };

    expect(summary.byActor).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "agent-1", count: 2 }),
        expect.objectContaining({ key: "agent-2", count: 1 }),
      ])
    );
    expect(summary.refusals[0]).toMatchObject({ count: 1 });
  });

  it("is refused with a clear reason when the audit log is disabled", async () => {
    runtime.audit = createMutationAuditLog({ enabled: false });
    await expect(executeSystem({ action: "audit_summary" } as never)).rejects.toThrow(
      /AUDIT_LOG_ENABLED/
    );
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
      setup_readiness: "read",
      audit_summary: "read",
      policy: "read",
      update_policy: "write",
    });
  });
});
