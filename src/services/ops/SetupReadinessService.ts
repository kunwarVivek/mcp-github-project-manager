import {
  buildSetupReadiness,
  type SetupCapability,
  type SetupReadiness,
  type SetupStatus,
} from "../../domain/briefs/ops";
import type {
  DoctorFinding,
  DoctorFix,
  DoctorOptions,
  DoctorReport,
  DoctorSeverity,
} from "./DoctorService";

/** How the inbound HTTP surface (`/mcp`, `/events/*`, `/api/v1/*`) authenticates callers. */
export type InboundAuthKind = "oauth" | "token" | "none";

/** Server configuration the doctor report does not carry but a capability depends on. */
export interface SetupContext {
  projectId?: string;
  /** SSE and/or webhooks are running. */
  eventsEnabled: boolean;
  dashboardEnabled: boolean;
  /** `build/ui/index.html` exists. */
  dashboardUiBuilt: boolean;
  /** `MCP_HTTP_ENABLED`: the remote `/mcp` endpoint is served. */
  mcpHttpEnabled: boolean;
  inboundAuth: InboundAuthKind;
  /** `EVENTS_ALLOW_UNAUTHENTICATED`. */
  allowUnauthenticated: boolean;
}

export interface SetupReadinessDeps {
  doctor: { run(options?: DoctorOptions): Promise<DoctorReport> };
  context(): SetupContext;
}

/** One line a human can act on, from a finding's fix. */
export function describeFix(fix: DoctorFix): string {
  const how = fix.command
    ? ` Run: ${fix.command}`
    : fix.env
      ? ` Set ${fix.env.name}${fix.env.value === undefined ? "" : `=${fix.env.value}`}.`
      : fix.nextAction
        ? ` Call ${fix.nextAction.tool} ${JSON.stringify(fix.nextAction.args)}.`
        : "";
  return `${fix.reason}${how}`;
}

/** How one finding bears on one capability. Absent = the finding does not concern it. */
type Impact = SetupStatus | undefined;
type Rule = (finding: DoctorFinding) => Impact;

const byId =
  (table: Record<string, SetupStatus>): Rule =>
  (finding) =>
    table[finding.id];

const byArea =
  (areas: readonly DoctorFinding["area"][]): Rule =>
  (finding) =>
    areas.includes(finding.area) ? severityImpact(finding.severity) : undefined;

/** Critical = the capability cannot run; warning = it runs impaired; info = no effect. */
function severityImpact(severity: DoctorSeverity): Impact {
  return severity === "critical" ? "unavailable" : severity === "warning" ? "degraded" : undefined;
}

const first =
  (...rules: Rule[]): Rule =>
  (finding) => {
    for (const rule of rules) {
      const impact = rule(finding);
      if (impact !== undefined) return impact;
    }
    return undefined;
  };

/** Writes denied (`policy.read-only`) stop every write path; a deny-list only narrows it. */
const policyWrites = byId({ "policy.read-only": "unavailable", "policy.deny-list": "degraded" });

const RULES: Record<SetupCapability, Rule> = {
  worker_loop: first(
    policyWrites,
    byArea(["credentials", "rate-limit", "registry", "project-fields", "storage"])
  ),
  review_gate: first(policyWrites, byArea(["credentials", "rate-limit"]), (finding) =>
    finding.id === "registry.unreachable" ? "unavailable" : undefined
  ),
  ai_planning: first(
    byId({
      "ai.unavailable": "unavailable",
      "ai.sampling-unsupported": "unavailable",
      "ai.sampling-active": "degraded",
    }),
    byArea(["ai", "credentials"])
  ),
  events: first(
    byId({
      "events.no-auth": "unavailable",
      "events.no-webhook-secret": "degraded",
    }),
    byArea(["events", "credentials"])
  ),
  dashboard: first(
    byId({ "events.no-auth": "unavailable", "events.unauthenticated": "degraded" }),
    byArea(["credentials", "storage"])
  ),
  remote_mcp: first(
    byId({ "events.no-auth": "unavailable", "events.unauthenticated": "degraded" }),
    byArea(["credentials"])
  ),
};

const WORSE: Record<SetupStatus, number> = { unavailable: 0, degraded: 1, ready: 2 };
const SEVERITY_RANK: Record<DoctorSeverity, number> = { critical: 0, warning: 1, info: 2 };

interface Verdict {
  status: SetupStatus;
  findings: DoctorFinding[];
  /** Fix for a condition no doctor finding describes (a switch that is off). */
  fix?: string;
}

function worst(a: Verdict, b: Verdict): Verdict {
  return WORSE[b.status] < WORSE[a.status] ? b : a;
}

/** Inbound-auth state as a verdict, shared by the dashboard and the remote endpoint. */
function inboundAuthVerdict(context: SetupContext, report: DoctorReport): Verdict {
  const exposure = report.findings.filter(
    (finding) => finding.id === "events.unauthenticated" || finding.id === "events.no-auth"
  );
  if (context.inboundAuth !== "none") return { status: "ready", findings: [] };
  if (context.allowUnauthenticated) {
    return { status: "degraded", findings: exposure };
  }
  return {
    status: "unavailable",
    findings: exposure,
    fix: "Require callers to sign in: set EVENTS_AUTH_TOKEN (shared bearer) or OAUTH_ISSUER and OAUTH_AUDIENCE (OAuth 2.1), then restart.",
  };
}

/**
 * SetupReadinessService: the doctor's flat finding list regrouped by what the
 * operator is trying to turn on (worker loop, review gate, AI planning, events,
 * dashboard, remote MCP). Reads nothing new from GitHub: capability status
 * comes from the doctor report plus switches the server already knows.
 */
export class SetupReadinessService {
  constructor(private readonly deps: SetupReadinessDeps) {}

  /**
   * The doctor run every surface shares (CLI, MCP tool, dashboard): an omitted
   * `projectId` is the server's configured `PROJECT_ID`, so each reports the
   * same verdict for the same environment.
   */
  run(options: DoctorOptions = {}): Promise<DoctorReport> {
    const projectId = options.projectId || this.deps.context().projectId || undefined;
    return this.deps.doctor.run({ ...options, projectId });
  }

  async evaluate(options: DoctorOptions = {}): Promise<SetupReadiness> {
    return this.fromReport(await this.run(options));
  }

  /** Same verdict from a report the caller already has (the CLI prints both). */
  fromReport(report: DoctorReport): SetupReadiness {
    const context = this.deps.context();
    const capabilities = (Object.keys(RULES) as SetupCapability[]).map((capability) => {
      const verdict = this.verdict(capability, report, context);
      const rule = RULES[capability];
      // The cause that blocks the capability is named first, then the milder ones.
      const impactRank = (finding: DoctorFinding) => WORSE[rule(finding) ?? "ready"];
      const ordered = [...verdict.findings].sort(
        (a, b) =>
          impactRank(a) - impactRank(b) || SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
      );
      const fix = ordered.find((finding) => finding.fix)?.fix;
      const blocking = fix !== undefined && ordered[0]?.fix === fix && impactRank(ordered[0]) === 0;
      return {
        capability,
        status: verdict.status,
        findingIds: ordered.map((finding) => finding.id),
        ...(verdict.status === "ready"
          ? {}
          : fix
            ? {
                fix:
                  blocking && verdict.fix
                    ? `${describeFix(fix)} Then: ${verdict.fix}`
                    : describeFix(fix),
              }
            : verdict.fix
              ? { fix: verdict.fix }
              : {}),
      };
    });
    return buildSetupReadiness(capabilities);
  }

  private verdict(
    capability: SetupCapability,
    report: DoctorReport,
    context: SetupContext
  ): Verdict {
    const rule = RULES[capability];
    let verdict: Verdict = { status: "ready", findings: [] };
    for (const finding of report.findings) {
      const impact = rule(finding);
      if (impact === undefined) continue;
      verdict = {
        status: WORSE[impact] < WORSE[verdict.status] ? impact : verdict.status,
        findings: [...verdict.findings, finding],
      };
    }
    // Info findings that carry no status impact are never listed for a ready capability.
    switch (capability) {
      case "worker_loop":
        if (context.projectId === undefined || context.projectId === "") {
          const fix =
            "Set PROJECT_ID to the GitHub project node id so agent fields can be verified and tasks read.";
          verdict = { ...worst(verdict, { status: "degraded", findings: [], fix }), fix };
        }
        break;
      case "events":
        if (!context.eventsEnabled) {
          verdict = worst(verdict, {
            status: "unavailable",
            findings: [],
            fix: "Enable the event system: SSE_ENABLED=true and/or WEBHOOK_SECRET, then restart.",
          });
        }
        break;
      case "dashboard":
        if (!context.dashboardEnabled) {
          verdict = worst(verdict, {
            status: "unavailable",
            findings: [],
            fix: "Set DASHBOARD_ENABLED=true and restart.",
          });
        } else if (!context.dashboardUiBuilt) {
          verdict = worst(verdict, {
            status: "unavailable",
            findings: [],
            fix: "Build the dashboard UI (npm run build) so build/ui/index.html exists.",
          });
        }
        if (context.dashboardEnabled)
          verdict = mergeAuth(verdict, inboundAuthVerdict(context, report));
        break;
      case "remote_mcp":
        if (!context.mcpHttpEnabled) {
          verdict = worst(verdict, {
            status: "unavailable",
            findings: [],
            fix: "Set MCP_HTTP_ENABLED=true and restart to serve /mcp.",
          });
        } else {
          verdict = mergeAuth(verdict, inboundAuthVerdict(context, report));
        }
        break;
      default:
        break;
    }
    return verdict;
  }
}

function mergeAuth(verdict: Verdict, auth: Verdict): Verdict {
  const merged = worst(verdict, auth);
  const seen = new Set(verdict.findings.map((finding) => finding.id));
  return {
    status: merged.status,
    findings: [...verdict.findings, ...auth.findings.filter((finding) => !seen.has(finding.id))],
    fix: merged.fix ?? verdict.fix,
  };
}
