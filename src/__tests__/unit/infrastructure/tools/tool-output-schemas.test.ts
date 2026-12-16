import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromJsonSchema, type JsonSchemaType } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSetupReadiness } from "../../../../domain/briefs";
import { failedOutcome } from "../../../../domain/contract";
import { type ProjectSnapshot, ProjectSnapshotSchema } from "../../../../domain/insights/snapshot";
import { OpsPolicyStore } from "../../../../infrastructure/agent/OpsPolicyStore";
import { HealthService } from "../../../../infrastructure/health/HealthService";
import {
  createMutationAuditLog,
  type MutationAuditLog,
} from "../../../../infrastructure/observability/MutationAuditLog";
import { fullOutputSchemaOf } from "../../../../infrastructure/tools/compound/compound-tool-definitions";
import { LISTED_OUTPUT_SCHEMA } from "../../../../infrastructure/tools/compound/shared/output-schema";
import { specTools } from "../../../../infrastructure/tools/compound/tools";
import { executeAnalytics } from "../../../../infrastructure/tools/compound/tools/analytics/executor";
import { executeDiscoverTools } from "../../../../infrastructure/tools/compound/tools/discover_tools/executor";
import { executeSystem } from "../../../../infrastructure/tools/compound/tools/system/executor";
import { ToolRegistry } from "../../../../infrastructure/tools/ToolRegistry";
import { AnalyticsService } from "../../../../services/AnalyticsService";
import { BriefService } from "../../../../services/briefs/BriefService";
import { AuditSummaryService } from "../../../../services/ops/AuditSummaryService";
import type { DoctorReport } from "../../../../services/ops/DoctorService";
import { FakeGitHub } from "../../../helpers/FakeGitHub";
import { outputViolations } from "../../../helpers/outputContract";

/**
 * The output contract of the typed tools: what `tools/list` publishes as `outputSchema`, checked
 * with the validator an MCP client uses, against real results. The e2e suite
 * `output-contract.e2e.ts` covers every action through the dispatcher with stubbed GitHub; this
 * one covers the actions whose success shape the stub cannot reach (briefs, analytics, system).
 */

const NOW = new Date("2026-12-07T12:00:00Z");
const DAY = 86_400_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

const runtime = vi.hoisted(() => ({
  audit: undefined as unknown,
  policy: undefined as unknown,
  briefs: undefined as unknown,
  factory: undefined as unknown,
}));
vi.mock("../../../../infrastructure/tools/compound/shared/runtime", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAuditLog: () => runtime.audit,
  getAuditSummaryService: () => new AuditSummaryService(runtime.audit as MutationAuditLog),
  getOpsPolicyProvider: () => runtime.policy,
}));
vi.mock("../../../../infrastructure/tools/compound/shared/services", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getBriefService: () => runtime.briefs,
}));
vi.mock("../../../../infrastructure/tools/tool-factory", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createGitHubFactory: () => runtime.factory,
}));

/** The wire form of a result: what the dispatcher puts in `structuredContent`. */
const wire = (result: unknown) => JSON.parse(JSON.stringify(result)) as unknown;

async function expectConforms(tool: string, result: unknown, label: string) {
  expect(await outputViolations(tool, wire(result)), label).toEqual([]);
}

describe("published output schemas", () => {
  const listed = ToolRegistry.getInstance().getToolsForMCP();
  it("lists the same compact result envelope for every tool, never a per-action schema", () => {
    for (const tool of listed) {
      expect(tool.outputSchema, tool.name).toEqual(LISTED_OUTPUT_SCHEMA);
    }
    expect(JSON.stringify(listed.map((t) => t.outputSchema)).length).toBeLessThan(6_500);
  });

  it("holds every tool to a full object schema", () => {
    for (const tool of listed) {
      const full = fullOutputSchemaOf(tool.name);
      expect(full?.type, tool.name).toBe("object");
    }
  });

  it("discover_tools returns each action's full output schema for a tool or an action, and not in the overview", async () => {
    const one = (await executeDiscoverTools({ action: "create", tool: "manage_labels" })) as {
      matches: Array<{ output: { type: string; properties: Record<string, unknown> } }>;
    };
    expect(one.matches[0].output.properties).toHaveProperty("nextActions");

    const whole = (await executeDiscoverTools({ tool: "manage_labels" })) as {
      actionDetails: Array<{ action: string; output?: unknown }>;
    };
    expect(whole.actionDetails.map((d) => d.action)).toEqual(["list", "create"]);
    for (const d of whole.actionDetails) expect(d.output).toBeDefined();

    const domain = (await executeDiscoverTools({ domain: "labels" })) as {
      actionDetails: Array<{ output?: unknown }>;
    };
    for (const d of domain.actionDetails) expect(d.output).toBeUndefined();
  });

  it("every action of a spec tool declares the output its tool publishes", () => {
    for (const tool of specTools) {
      for (const spec of tool.specs) expect(spec.output, `${tool.name}.${spec.name}`).toBeDefined();
    }
  });

  it("admits a refusal from every typed tool and rejects an incomplete one", async () => {
    for (const tool of listed.filter((t) => t.name !== "discover_tools")) {
      await expectConforms(
        tool.name,
        failedOutcome("SOME_CODE", {
          state: { message: "m" },
          failures: [{ target: "t", reason: "r" }],
        }),
        tool.name
      );
      const schema = fromJsonSchema(fullOutputSchemaOf(tool.name) as JsonSchemaType);
      const bogus = await schema["~standard"].validate({ ok: false, code: "X" });
      expect(bogus.issues, `${tool.name}: a refusal without nextActions`).toBeDefined();
    }
  });

  it("rejects a result whose fields have the wrong type", async () => {
    const issues = await outputViolations("manage_labels", {
      items: [{ name: 1, color: "x", description: "" }],
      pageInfo: { hasMore: false },
      truncated: false,
      view: "summary",
    });
    expect(issues?.length).toBeGreaterThan(0);
  });
});

describe("system outputs", () => {
  let dir: string;
  let audit: MutationAuditLog;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "output-contract-"));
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

  it("policy, update_policy (applied and refused), audit_query and audit_summary", async () => {
    audit.recordMutation({
      tool: "manage_issues",
      action: "create",
      target: "issue:1",
      outcome: "error",
      error: "PolicyDenied: read-only",
      durationMs: 3,
      args: {},
      actor: "agent-1",
    });
    await expectConforms("system", await executeSystem({ action: "policy" } as never), "policy");
    await expectConforms(
      "system",
      await executeSystem({ action: "update_policy", stale: { defaultMinutes: 60 } } as never),
      "update_policy"
    );
    await expectConforms(
      "system",
      await executeSystem({ action: "update_policy" } as never),
      "update_policy refused"
    );
    for (const view of ["summary", "detail"]) {
      await expectConforms(
        "system",
        await executeSystem({ action: "audit_query", limit: 50, view } as never),
        `audit_query ${view}`
      );
    }
    await expectConforms(
      "system",
      await executeSystem({ action: "audit_summary" } as never),
      "audit_summary"
    );
  });

  it("health_check, setup_readiness and doctor shapes", async () => {
    await expectConforms("system", await new HealthService({}).check(), "health_check");
    await expectConforms(
      "system",
      buildSetupReadiness([
        { capability: "events", status: "degraded", findingIds: ["events.x"], fix: "set it" },
        { capability: "dashboard", status: "ready", findingIds: [] },
      ]),
      "setup_readiness"
    );
    const report = {
      status: "degraded",
      checkedAt: NOW.toISOString(),
      checks: {
        credentials: "pass",
        "rate-limit": "pass",
        "project-fields": "warn",
        registry: "skipped",
        events: "pass",
        storage: "pass",
        ai: "fail",
        policy: "pass",
      },
      findings: [
        {
          id: "project-fields.id-missing",
          severity: "warning",
          area: "project-fields",
          message: "no PROJECT_ID",
          fix: {
            reason: "pick one",
            env: { name: "PROJECT_ID" },
            command: "gh project list",
            nextAction: {
              tool: "system",
              args: { action: "doctor" },
              effect: "read",
              reason: "recheck",
            },
          },
          candidates: [{ number: 1, title: "P", id: "PVT_1", url: "https://x", closed: false }],
        },
      ],
    } satisfies DoctorReport;
    await expectConforms("system", report, "doctor");
  });
});

describe("analytics outputs", () => {
  function snapshot(over: Partial<ProjectSnapshot> = {}): ProjectSnapshot {
    return ProjectSnapshotSchema.parse({
      meta: {
        projectId: "PVT_1",
        title: "P",
        repo: { owner: "o", repo: "r" },
        takenAt: NOW.toISOString(),
        graphqlCost: 3,
        pages: 1,
        truncation: { notes: [] },
        totals: { items: 2, pullRequests: 0, milestones: 1 },
      },
      items: [7, 8].map((number) => ({
        itemId: `I${number}`,
        number,
        nodeId: `N${number}`,
        title: `issue ${number}`,
        url: `https://github.com/o/r/issues/${number}`,
        state: "open",
        createdAt: ago(3 * DAY),
        updatedAt: ago(DAY),
        status: "Todo",
      })),
      milestones: [
        {
          number: 1,
          title: "v1",
          state: "open",
          openIssues: 3,
          closedIssues: 1,
          dueOn: ago(2 * DAY),
        },
      ],
      iterations: [],
      pullRequests: [],
      agents: [],
      platform: { claimDrift: {} },
      ...over,
    });
  }

  const items = [1, 2, 3].map((n) => ({
    id: `PVTI_${n}`,
    type: "ISSUE" as const,
    createdAt: ago(10 * DAY),
    updatedAt: ago(DAY),
    closedAt: n === 1 ? ago(2 * DAY) : null,
    state: n === 1 ? "CLOSED" : "OPEN",
    status: n === 1 ? "Done" : "Todo",
    points: n,
    iteration: { id: "it1", title: "Sprint 1", startDate: ago(7 * DAY).slice(0, 10), duration: 14 },
    milestone: { title: "v1", dueOn: ago(DAY), state: "open" },
    fields: { Priority: "High" },
  }));

  beforeEach(() => {
    runtime.briefs = new BriefService({
      snapshots: { take: async () => snapshot() },
      now: () => NOW,
    });
    runtime.factory = {
      createProjectAnalyticsRepository: () => ({
        listItems: async () => ({ items, truncated: false }),
      }),
    };
  });

  const briefs: Array<[string, Record<string, unknown>]> = [
    ["milestone_health", {}],
    ["milestone_health", { milestone: "v1" }],
    ["sprint_health", {}],
    ["status_draft", {}],
    ["sprint_plan_preview", { capacity: 10 }],
    ["exec_summary", {}],
    ["standup", {}],
    ["capacity", {}],
    ["assignment_plan", { agentIds: ["a1"] }],
    ["agent_scorecards", { days: 7 }],
    ["trends", { periodDays: 3 }],
    ["backlog_health", {}],
    ["prd_funnel", {}],
    ["critical_path", {}],
    ["bottlenecks", {}],
    ["inflight_etas", {}],
    ["policy_vs_actual", {}],
    ["release_readiness", { milestone: "v1" }],
  ];

  it.each(briefs)("%s conforms", async (action, extra) => {
    let result: unknown;
    try {
      result = await executeAnalytics({ action, projectId: "PVT_1", ...extra } as never);
    } catch (error) {
      // A brief that refuses (no sprint to judge) throws before it has an output.
      expect(String(error)).toMatch(/sprint|iteration/i);
      return;
    }
    await expectConforms("analytics", result, action);
  });

  const reports: Array<[string, Record<string, unknown>]> = [
    ["sprint_velocity", {}],
    ["sprint_burndown", {}],
    ["cycle_time", {}],
    ["throughput", {}],
    ["throughput", { bucket: "day" }],
    ["project_summary", {}],
  ];

  it.each(reports)("%s conforms", async (action, extra) => {
    expect(AnalyticsService).toBeDefined();
    const result = await executeAnalytics({ action, projectId: "PVT_1", ...extra } as never);
    await expectConforms("analytics", result, action);
  });
});
