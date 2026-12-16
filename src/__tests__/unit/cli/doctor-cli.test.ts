import { describe, expect, it, vi } from "vitest";
import { type DoctorRuntime, runDoctorCli } from "../../../cli/doctor-cli";
import { buildSetupReadiness } from "../../../domain/briefs/ops";
import type { DoctorReport } from "../../../services/ops/DoctorService";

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

function runtime(report: DoctorReport): DoctorRuntime {
  return {
    projectId: "PVT_1",
    run: vi.fn(async () => report),
    readiness: (r) =>
      buildSetupReadiness([
        {
          capability: "worker_loop",
          status: r.status === "broken" ? "unavailable" : "ready",
          findingIds: r.findings.filter((f) => f.area === "credentials").map((f) => f.id),
        },
        { capability: "ai_planning", status: "ready", findingIds: [] },
      ]),
  };
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) },
  };
}

const broken: DoctorReport = {
  status: "broken",
  checkedAt: "2026-12-16T00:00:00.000Z",
  checks,
  findings: [
    {
      id: "credentials.not-configured",
      severity: "critical",
      area: "credentials",
      message: "No GitHub credential is available.",
      fix: { reason: "Sign in.", command: "auth login" },
    },
    { id: "policy.audit-disabled", severity: "warning", area: "policy", message: "Audit is off." },
  ],
};
const ok: DoctorReport = { ...broken, status: "ok", findings: [] };

describe("doctor CLI", () => {
  it("exits 1 when the report is broken and groups findings under their capability", async () => {
    const { io, out } = capture();
    const code = await runDoctorCli([], { io, loadRuntime: async () => runtime(broken) });
    expect(code).toBe(1);
    const text = out.join("");
    expect(text).toMatch(/unavailable\s+Worker loop\n\s+\[critical\] credentials\.not-configured/);
    expect(text).toContain("fix: Sign in. Run: auth login");
    expect(text).toMatch(/Other findings\n\s+\[warning\] policy\.audit-disabled/);
  });

  it("exits 0 for a healthy report", async () => {
    const { io, out } = capture();
    expect(await runDoctorCli([], { io, loadRuntime: async () => runtime(ok) })).toBe(0);
    expect(out.join("")).toContain("Setup: ok");
  });

  it("prints report and readiness as JSON and keeps the exit code", async () => {
    const { io, out } = capture();
    const code = await runDoctorCli(["--json"], { io, loadRuntime: async () => runtime(broken) });
    expect(code).toBe(1);
    const parsed = JSON.parse(out.join(""));
    expect(parsed.report.status).toBe("broken");
    expect(parsed.readiness.capabilities[0]).toMatchObject({
      capability: "worker_loop",
      status: "unavailable",
    });
  });

  it("runs the doctor for the configured project and forwards server flags", async () => {
    const { io } = capture();
    const rt = runtime(ok);
    const load = vi.fn(async () => rt);
    await runDoctorCli(["--owner", "acme", "--repo=widgets", "--json"], { io, loadRuntime: load });
    expect(load).toHaveBeenCalledWith(["--owner", "acme", "--repo=widgets"]);
    expect(rt.run).toHaveBeenCalledWith({ projectId: "PVT_1" });
  });

  it("answers --help without loading the server config, and rejects unknown flags with exit 2", async () => {
    const load = vi.fn();
    const help = capture();
    expect(await runDoctorCli(["--help"], { io: help.io, loadRuntime: load })).toBe(0);
    expect(help.out.join("")).toContain("Usage: mcp-github-project-manager doctor");
    const bad = capture();
    expect(await runDoctorCli(["--nope"], { io: bad.io, loadRuntime: load })).toBe(2);
    expect(bad.err.join("")).toContain('Unknown argument "--nope"');
    expect(load).not.toHaveBeenCalled();
  });

  it("prints the candidate projects of a finding, one PROJECT_ID line each", async () => {
    const { io, out } = capture();
    const report: DoctorReport = {
      ...ok,
      status: "degraded",
      findings: [
        {
          id: "project-fields.id-missing",
          severity: "warning",
          area: "project-fields",
          message: "PROJECT_ID is not set.",
          fix: { reason: "Set PROJECT_ID.", env: { name: "PROJECT_ID", value: "PVT_9" } },
          candidates: [
            {
              number: 9,
              title: "Roadmap",
              id: "PVT_9",
              url: "https://github.com/orgs/o/projects/9",
              closed: false,
            },
          ],
        },
      ],
    };
    await runDoctorCli([], { io, loadRuntime: async () => runtime(report) });
    expect(out.join("")).toContain(
      "#9 Roadmap  PROJECT_ID=PVT_9  https://github.com/orgs/o/projects/9"
    );
  });
});
