import { describe, expect, it } from "vitest";
import { AGENT_FIELDS } from "../../../../domain/agent-orchestration-types";
import {
  type DoctorConfig,
  type DoctorDeps,
  type DoctorHealthSnapshot,
  DoctorService,
} from "../../../../services/ops/DoctorService";

const healthy: DoctorHealthSnapshot = {
  services: {
    github: {
      connected: true,
      authentication: { mode: "token", source: "env" },
      rateLimits: {
        core: { remaining: 4900, limit: 5000 },
        graphql: { remaining: 4900, limit: 5000 },
      },
    },
    ai: {
      available: true,
      circuitState: "closed",
      models: { available: ["main"], unavailable: [] },
    },
  },
};

const config: DoctorConfig = {
  eventsEnabled: false,
  eventsAuthConfigured: false,
  eventsAllowUnauthenticated: false,
  webhookSecretConfigured: false,
  webhookAllowUnsigned: false,
  webhookHost: "127.0.0.1",
  auditEnabled: true,
  readOnly: false,
  denyActions: [],
  rateLimitFloor: 100,
};

function doctor(overrides: Partial<DoctorDeps> & { cfg?: Partial<DoctorConfig> } = {}) {
  const { cfg, ...deps } = overrides;
  return new DoctorService({
    health: async () => healthy,
    config: () => ({ ...config, ...cfg }),
    now: () => new Date("2026-12-07T00:00:00Z"),
    ...deps,
  });
}

describe("DoctorService", () => {
  it("reports ok when everything checks out", async () => {
    const report = await doctor({
      scopes: async () => ({ status: "known", scopes: ["repo", "project"] }),
      projectFieldNames: async () => Object.values(AGENT_FIELDS),
      registryExists: async () => true,
      storage: async () => [{ label: "cache", envVar: "CACHE_DIRECTORY", path: "/c" }],
    }).run({ projectId: "PVT_1" });
    expect(report.findings).toEqual([]);
    expect(report.status).toBe("ok");
    expect(report.checks["project-fields"]).toBe("pass");
  });

  it("names a missing agent field and offers the setup_fields call as the fix", async () => {
    const present = Object.values(AGENT_FIELDS).filter((f) => f !== AGENT_FIELDS.HEARTBEAT_AT);
    const report = await doctor({ projectFieldNames: async () => present }).run({
      projectId: "PVT_1",
    });
    const finding = report.findings.find((f) => f.id === "project-fields.missing");
    expect(finding?.message).toContain("agent_heartbeat_at");
    expect(finding?.fix?.nextAction).toMatchObject({
      tool: "agent_manage",
      args: { action: "setup_fields", projectId: "PVT_1" },
    });
    expect(report.status).toBe("degraded");
  });

  it("skips the field check when no project is given", async () => {
    const report = await doctor({ projectFieldNames: async () => [] }).run();
    expect(report.checks["project-fields"]).toBe("skipped");
    expect(report.findings).toEqual([]);
  });

  it("is broken, with a sign-in fix, when no credential exists", async () => {
    const report = await doctor({
      health: async () => ({
        services: {
          ...healthy.services,
          github: { connected: false, error: { kind: "not_configured", message: "none" } },
        },
      }),
    }).run();
    expect(report.status).toBe("broken");
    expect(report.findings[0]).toMatchObject({
      id: "credentials.not-configured",
      severity: "critical",
    });
    expect(report.findings[0].fix?.command).toBe("auth login");
  });

  it("flags a classic token missing the project scope with the refresh command", async () => {
    const report = await doctor({
      scopes: async () => ({ status: "known", scopes: ["repo"] }),
    }).run();
    expect(report.findings[0]).toMatchObject({
      id: "credentials.missing-scope",
      severity: "critical",
    });
    expect(report.findings[0].fix?.command).toContain("project");
  });

  it("warns on a nearly exhausted bucket and is critical below the floor", async () => {
    const low = (graphql: number) => async (): Promise<DoctorHealthSnapshot> => ({
      services: {
        ...healthy.services,
        github: {
          ...healthy.services.github,
          rateLimits: {
            core: { remaining: 4900, limit: 5000 },
            graphql: { remaining: graphql, limit: 5000, resetAt: "2026-12-07T01:00:00Z" },
          },
        },
      },
    });
    expect((await doctor({ health: low(400) }).run()).findings[0]).toMatchObject({
      id: "rate-limit.graphql",
      severity: "warning",
    });
    const critical = (await doctor({ health: low(50) }).run()).findings[0];
    expect(critical.severity).toBe("critical");
    expect(critical.message).toContain("2026-12-07T01:00:00Z");
  });

  it("is critical, naming the env var, when the cache or audit directory is not writable", async () => {
    const report = await doctor({
      storage: async () => [
        {
          label: "cache",
          envVar: "CACHE_DIRECTORY",
          path: "/root/.mcp-cache",
          error: "EACCES: permission denied",
        },
        { label: "audit log", envVar: "AUDIT_LOG_PATH", path: "/audit" },
      ],
    }).run();
    expect(report.status).toBe("broken");
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0].fix?.env?.name).toBe("CACHE_DIRECTORY");
    expect(report.checks.storage).toBe("fail");
  });

  it("is critical when the registry branch cannot be reached", async () => {
    const report = await doctor({
      registryExists: async () => {
        throw new Error("403 forbidden");
      },
    }).run();
    expect(report.findings[0]).toMatchObject({ id: "registry.unreachable", severity: "critical" });
  });

  it("flags unauthenticated events on a public interface as critical", async () => {
    const report = await doctor({
      cfg: { eventsEnabled: true, eventsAllowUnauthenticated: true, webhookHost: "0.0.0.0" },
    }).run();
    expect(report.findings[0]).toMatchObject({
      id: "events.unauthenticated",
      severity: "critical",
    });
  });

  it("warns when the audit log is off and lists critical findings first", async () => {
    const report = await doctor({
      cfg: { auditEnabled: false },
      registryExists: async () => {
        throw new Error("nope");
      },
    }).run();
    expect(report.findings.map((f) => f.severity)).toEqual(["critical", "warning"]);
    expect(report.findings[1].fix?.env).toEqual({ name: "AUDIT_LOG_ENABLED", value: "true" });
  });
});
