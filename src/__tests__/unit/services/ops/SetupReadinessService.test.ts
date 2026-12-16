import { describe, expect, it } from "vitest";
import type { DoctorFinding, DoctorReport } from "../../../../services/ops/DoctorService";
import {
  type SetupContext,
  SetupReadinessService,
} from "../../../../services/ops/SetupReadinessService";

const checks: DoctorReport["checks"] = {
  credentials: "pass",
  "rate-limit": "pass",
  "project-fields": "pass",
  registry: "pass",
  events: "pass",
  storage: "pass",
  ai: "pass",
  policy: "pass",
};

const context: SetupContext = {
  projectId: "PVT_1",
  eventsEnabled: true,
  dashboardEnabled: true,
  dashboardUiBuilt: true,
  mcpHttpEnabled: true,
  inboundAuth: "token",
  allowUnauthenticated: false,
};

function report(findings: DoctorFinding[]): DoctorReport {
  return { status: "ok", checkedAt: "2026-12-16T00:00:00.000Z", checks, findings };
}

function evaluate(findings: DoctorFinding[], overrides: Partial<SetupContext> = {}) {
  const service = new SetupReadinessService({
    doctor: { run: async () => report(findings) },
    context: () => ({ ...context, ...overrides }),
  });
  return service.evaluate().then((readiness) => {
    const by = Object.fromEntries(readiness.capabilities.map((c) => [c.capability, c]));
    return { readiness, by };
  });
}

const finding = (
  id: string,
  area: DoctorFinding["area"],
  severity: DoctorFinding["severity"],
  fix?: DoctorFinding["fix"]
): DoctorFinding => ({ id, area, severity, message: id, fix });

describe("SetupReadinessService", () => {
  it("is ready everywhere when the doctor has nothing to say", async () => {
    const { by } = await evaluate([]);
    for (const entry of Object.values(by)) {
      expect(entry).toEqual({ capability: entry.capability, status: "ready", findingIds: [] });
    }
  });

  it("makes a rejected credential block every GitHub-backed capability", async () => {
    const fix = { reason: "Sign in.", command: "auth login" };
    const { by } = await evaluate([
      finding("credentials.bad-credentials", "credentials", "critical", fix),
    ]);
    for (const capability of ["worker_loop", "review_gate", "ai_planning", "events", "dashboard"]) {
      expect(by[capability].status).toBe("unavailable");
      expect(by[capability].findingIds).toEqual(["credentials.bad-credentials"]);
      expect(by[capability].fix).toBe("Sign in. Run: auth login");
    }
  });

  it("degrades the worker loop for missing agent fields but leaves the review gate ready", async () => {
    const { by } = await evaluate([
      finding("project-fields.missing", "project-fields", "warning", {
        reason: "Create the fields.",
        env: { name: "X" },
      }),
    ]);
    expect(by.worker_loop.status).toBe("degraded");
    expect(by.worker_loop.findingIds).toEqual(["project-fields.missing"]);
    expect(by.review_gate.status).toBe("ready");
  });

  it("degrades the worker loop without a project and says how to fix it", async () => {
    const { by } = await evaluate([], { projectId: undefined });
    expect(by.worker_loop.status).toBe("degraded");
    expect(by.worker_loop.findingIds).toEqual([]);
    expect(by.worker_loop.fix).toContain("PROJECT_ID");
  });

  it("treats read-only mode as no worker loop and no review gate", async () => {
    const { by } = await evaluate([finding("policy.read-only", "policy", "info")]);
    expect(by.worker_loop.status).toBe("unavailable");
    expect(by.review_gate.status).toBe("unavailable");
    expect(by.ai_planning.status).toBe("ready");
  });

  it("maps AI findings: none configured is unavailable, sampling is degraded, an open circuit is degraded", async () => {
    expect((await evaluate([finding("ai.unavailable", "ai", "info")])).by.ai_planning.status).toBe(
      "unavailable"
    );
    expect(
      (await evaluate([finding("ai.sampling-active", "ai", "info")])).by.ai_planning.status
    ).toBe("degraded");
    expect(
      (await evaluate([finding("ai.circuit-open", "ai", "warning")])).by.ai_planning.status
    ).toBe("degraded");
    // an informational CLI probe failure changes nothing
    expect(
      (await evaluate([finding("ai.cli-probe-failed", "ai", "info")])).by.ai_planning.status
    ).toBe("ready");
  });

  it("reports events as off, refused, or degraded", async () => {
    expect((await evaluate([], { eventsEnabled: false })).by.events.status).toBe("unavailable");
    expect(
      (await evaluate([finding("events.no-auth", "events", "warning")])).by.events.status
    ).toBe("unavailable");
    expect(
      (await evaluate([finding("events.no-webhook-secret", "events", "info")])).by.events.status
    ).toBe("degraded");
  });

  it("needs the dashboard switch, the built UI and inbound auth", async () => {
    expect((await evaluate([], { dashboardEnabled: false })).by.dashboard.fix).toContain(
      "DASHBOARD_ENABLED"
    );
    expect((await evaluate([], { dashboardUiBuilt: false })).by.dashboard.fix).toContain(
      "build/ui/index.html"
    );
    const open = await evaluate([], { inboundAuth: "none", allowUnauthenticated: false });
    expect(open.by.dashboard.status).toBe("unavailable");
    expect(open.by.remote_mcp.status).toBe("unavailable");
    const dev = await evaluate([finding("events.unauthenticated", "events", "warning")], {
      inboundAuth: "none",
      allowUnauthenticated: true,
    });
    expect(dev.by.dashboard.status).toBe("degraded");
    expect(dev.by.dashboard.findingIds).toEqual(["events.unauthenticated"]);
    expect((await evaluate([], { mcpHttpEnabled: false })).by.remote_mcp.status).toBe(
      "unavailable"
    );
  });

  it("lists broken capabilities first and picks the most severe finding's fix", async () => {
    const { readiness, by } = await evaluate([
      finding("rate-limit.core", "rate-limit", "critical", {
        reason: "Wait.",
        env: { name: "RATE_LIMIT_FLOOR" },
      }),
      finding("project-fields.missing", "project-fields", "warning", {
        reason: "Create.",
        command: "c",
      }),
    ]);
    expect(readiness.capabilities[0].status).toBe("unavailable");
    expect(by.worker_loop.findingIds).toEqual(["rate-limit.core", "project-fields.missing"]);
    expect(by.worker_loop.fix).toBe("Wait. Set RATE_LIMIT_FLOOR.");
  });

  it("explains a missing PROJECT_ID with the owner's candidate projects in the worker-loop fix", async () => {
    const candidates = [
      {
        number: 9,
        title: "Roadmap",
        id: "PVT_9",
        url: "https://github.com/orgs/o/projects/9",
        closed: false,
      },
    ];
    const { by } = await evaluate(
      [
        {
          id: "project-fields.id-missing",
          area: "project-fields",
          severity: "warning",
          message: "PROJECT_ID is not set",
          fix: {
            reason: "Set PROJECT_ID to the project the agents work on.",
            env: { name: "PROJECT_ID", value: "PVT_9" },
          },
          candidates,
        },
      ],
      { projectId: undefined }
    );

    expect(by.worker_loop).toMatchObject({
      status: "degraded",
      findingIds: ["project-fields.id-missing"],
    });
    expect(by.worker_loop.fix).toContain("Set PROJECT_ID=PVT_9.");
  });
});
