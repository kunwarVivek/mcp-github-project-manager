import type { SetupCapability, SetupReadiness } from "../domain/briefs/ops";
import {
  candidateLine,
  type DoctorFinding,
  type DoctorOptions,
  type DoctorReport,
} from "../services/ops/DoctorService";
import { describeFix } from "../services/ops/SetupReadinessService";
import { type CliIo, processIo } from "./io";

export const DOCTOR_USAGE = `Usage: mcp-github-project-manager doctor [options]

Check the server setup without an MCP client: credentials and scopes, rate
limits, project fields, the agent registry, events, storage, AI and policy. Uses
the same configuration as the server (.env, SECRETS_DIR, --owner/--repo/--token).

Options:
  --json                 Print { report, readiness } as JSON
  -e, --env-file <path>  .env file to read (default: .env in the working directory)
  -o, --owner <owner>    GitHub owner (overrides GITHUB_OWNER)
  -r, --repo <repo>      GitHub repository (overrides GITHUB_REPO)
  -t, --token <token>    GitHub token (overrides GITHUB_TOKEN)
  -h, --help             Show this help

Exit code: 0 when nothing is critical, 1 when a finding is critical, 2 on bad arguments.
`;

/** What the CLI needs from a configured server: the doctor run and the capability view of its report. */
export interface DoctorRuntime {
  run(options: DoctorOptions): Promise<DoctorReport>;
  readiness(report: DoctorReport): SetupReadiness;
  projectId?: string;
}

export interface DoctorCliDeps {
  readonly io?: CliIo;
  /**
   * Builds the runtime from the server flags (`--owner`, `--repo`, ...). Default:
   * the container the server itself uses.
   */
  readonly loadRuntime?: (serverArgs: string[]) => Promise<DoctorRuntime>;
}

const SERVER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-e",
  "--env-file",
  "-o",
  "--owner",
  "-r",
  "--repo",
  "-t",
  "--token",
]);

interface ParsedArgs {
  json: boolean;
  help: boolean;
  /** Flags shared with the server, forwarded untouched. */
  serverArgs: string[];
  error?: string;
}

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = { json: false, help: false, serverArgs: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") parsed.json = true;
    else if (arg === "-h" || arg === "--help") parsed.help = true;
    else if (SERVER_VALUE_FLAGS.has(arg)) {
      const value = argv[++i];
      if (value === undefined) return { ...parsed, error: `${arg} needs a value.` };
      parsed.serverArgs.push(arg, value);
    } else if (/^--(env-file|owner|repo|token)=/.test(arg)) parsed.serverArgs.push(arg);
    else return { ...parsed, error: `Unknown argument "${arg}".` };
  }
  return parsed;
}

const STATUS_MARK = { ready: "ready      ", degraded: "degraded   ", unavailable: "unavailable" };
const CAPABILITY_TITLE: Record<SetupCapability, string> = {
  worker_loop: "Worker loop",
  review_gate: "Review gate",
  ai_planning: "AI planning",
  events: "Events",
  dashboard: "Dashboard",
  remote_mcp: "Remote MCP",
};

function findingLines(finding: DoctorFinding, indent: string): string[] {
  const lines = [`${indent}[${finding.severity}] ${finding.id}: ${finding.message}`];
  if (finding.fix) lines.push(`${indent}    fix: ${describeFix(finding.fix)}`);
  for (const project of finding.candidates ?? []) {
    lines.push(`${indent}      ${candidateLine(project)}`);
  }
  return lines;
}

/** Capabilities with the findings that explain them, then findings no capability uses. */
export function formatDoctorReport(report: DoctorReport, readiness: SetupReadiness): string {
  const byId = new Map(report.findings.map((finding) => [finding.id, finding]));
  const claimed = new Set<string>();
  const lines = [`Setup: ${report.status} (checked ${report.checkedAt})`, ""];
  for (const entry of readiness.capabilities) {
    lines.push(`${STATUS_MARK[entry.status]}  ${CAPABILITY_TITLE[entry.capability]}`);
    for (const id of entry.findingIds) {
      claimed.add(id);
      const finding = byId.get(id);
      if (finding) lines.push(...findingLines(finding, "    "));
    }
    if (entry.fix && entry.findingIds.length === 0) lines.push(`      fix: ${entry.fix}`);
  }
  const rest = report.findings.filter((finding) => !claimed.has(finding.id));
  if (rest.length > 0) {
    lines.push("", "Other findings");
    for (const finding of rest) lines.push(...findingLines(finding, "  "));
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Loads the server's real configuration. `src/env.ts` parses `process.argv` with
 * the server's own flags at import time, so argv is rewritten to the forwarded
 * server flags before it is imported; its required-config check exits the process
 * when GITHUB_OWNER / GITHUB_REPO are missing, which is the right answer here.
 * Hence the dynamic imports: a static one would run that at `--help` and in tests.
 */
async function loadServerRuntime(serverArgs: string[]): Promise<DoctorRuntime> {
  process.argv = [process.argv[0], process.argv[1], ...serverArgs];
  const { PROJECT_ID, GITHUB_OWNER, GITHUB_REPO } = await import("../env");
  const { resolveGitHubAuth } = await import("../infrastructure/github/auth/resolveGitHubAuth");
  const { GitHubAuthUnavailableError } = await import("../infrastructure/github/auth/GitHubAuth");
  const { DoctorService } = await import("../services/ops/DoctorService");
  const { SetupReadinessService } = await import("../services/ops/SetupReadinessService");
  const { createDoctorService, doctorConfigFromEnv } = await import(
    "../infrastructure/health/createDoctorService"
  );
  const { setupContextFromEnv } = await import("../infrastructure/ops/createOpsServices");

  let doctor: InstanceType<typeof DoctorService>;
  try {
    const { configureContainer } = await import("../container");
    const container = configureContainer(resolveGitHubAuth(), GITHUB_OWNER, GITHUB_REPO);
    doctor = createDoctorService(
      container.resolve("HealthService"),
      container.resolve("GitHubRepositoryFactory")
    );
  } catch (error) {
    if (!(error instanceof GitHubAuthUnavailableError)) throw error;
    // No credential: still report everything that does not need GitHub.
    doctor = new DoctorService({
      health: async () => ({
        services: {
          github: {
            connected: false,
            error: { kind: "not_configured", message: error.message },
          },
          ai: {
            available: false,
            circuitState: "closed",
            models: { available: [], unavailable: [] },
          },
        },
      }),
      config: doctorConfigFromEnv,
    });
  }
  const readiness = new SetupReadinessService({ doctor, context: setupContextFromEnv });
  return {
    run: (options) => doctor.run(options),
    readiness: (report) => readiness.fromReport(report),
    projectId: PROJECT_ID || undefined,
  };
}

/** `mcp-github-project-manager doctor [--json]`. Returns the process exit code. */
export async function runDoctorCli(argv: string[], deps: DoctorCliDeps = {}): Promise<number> {
  const io = deps.io ?? processIo;
  const args = parseArgs(argv);
  if (args.error) {
    io.stderr(`${args.error}\n\n${DOCTOR_USAGE}`);
    return 2;
  }
  if (args.help) {
    io.stdout(DOCTOR_USAGE);
    return 0;
  }

  const runtime = await (deps.loadRuntime ?? loadServerRuntime)(args.serverArgs);
  const report = await runtime.run({ projectId: runtime.projectId });
  const readiness = runtime.readiness(report);
  io.stdout(
    args.json
      ? `${JSON.stringify({ report, readiness }, null, 2)}\n`
      : formatDoctorReport(report, readiness)
  );
  return report.status === "broken" ? 1 : 0;
}
