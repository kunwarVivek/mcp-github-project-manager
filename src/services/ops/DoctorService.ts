import { AGENT_FIELDS } from "../../domain/agent-orchestration-types";
import type { NextAction } from "../../domain/contract/actions";

/**
 * DoctorService: one call that checks everything an operator would otherwise
 * probe by hand - credentials and scopes, rate-limit buckets, the agent
 * project fields, the agent registry branch, the events/webhook surface, AI
 * providers and the permission/audit policy - and answers with findings, each
 * carrying severity and the fix (a ready tool call, an env variable, or a
 * command).
 *
 * Recommend-only: it never changes anything. Every probe is an injected
 * boundary (see {@link DoctorDeps}) so the verdict logic is testable without
 * GitHub; infrastructure wires the real probes.
 */

export type DoctorSeverity = "critical" | "warning" | "info";

export type DoctorArea =
  | "credentials"
  | "rate-limit"
  | "project-fields"
  | "registry"
  | "events"
  | "storage"
  | "ai"
  | "policy";

/** How to resolve a finding. At least one of the three is set. */
export interface DoctorFix {
  /** What the fix does. */
  reason: string;
  /** A ready-to-send MCP tool call. */
  nextAction?: NextAction;
  /** An environment variable to set (restart required). */
  env?: { name: string; value?: string };
  /** A shell command for the operator. */
  command?: string;
}

export interface DoctorFinding {
  /** Stable machine id, e.g. `project-fields.missing`. */
  id: string;
  severity: DoctorSeverity;
  area: DoctorArea;
  message: string;
  fix?: DoctorFix;
}

export type DoctorAreaState = "pass" | "warn" | "fail" | "skipped";

export interface DoctorReport {
  /** `broken` = a critical finding; `degraded` = warnings only; otherwise `ok`. */
  status: "ok" | "degraded" | "broken";
  checkedAt: string;
  checks: Record<DoctorArea, DoctorAreaState>;
  /** Critical first, then warning, then info. */
  findings: DoctorFinding[];
}

/** The slice of the health check the doctor reads (HealthService.check() satisfies it). */
export interface DoctorHealthSnapshot {
  services: {
    github: {
      connected: boolean;
      authentication?: { mode: string; source: string };
      viewer?: string;
      rateLimits?: {
        core: { remaining: number; limit: number; resetAt?: string };
        graphql?: { remaining: number; limit: number; resetAt?: string };
      };
      error?: { kind: string; status?: number; message: string };
    };
    ai: {
      available: boolean;
      circuitState: string;
      models: { available: string[]; unavailable: string[] };
    };
  };
}

/** Token scope inspection (classic tokens report scopes; fine-grained ones cannot). */
export type DoctorScopeInspection =
  | { status: "known"; scopes: readonly string[] }
  | { status: "unknown" | "rejected" | "unreachable" };

/** Server configuration the doctor reasons about. */
export interface DoctorConfig {
  /** Event system (SSE and/or webhooks) is running. */
  eventsEnabled: boolean;
  /** `/events/*` has a shared token or an OAuth issuer. */
  eventsAuthConfigured: boolean;
  eventsAllowUnauthenticated: boolean;
  webhookSecretConfigured: boolean;
  webhookAllowUnsigned: boolean;
  /** Interface the HTTP server binds. */
  webhookHost: string;
  auditEnabled: boolean;
  readOnly: boolean;
  denyActions: readonly string[];
  /** Quota below which GitHub calls wait for the reset. */
  rateLimitFloor: number;
}

/** One directory the server must write to, probed by creating it when absent. */
export interface DoctorStorageProbe {
  /** What lives there, e.g. "cache" or "audit log". */
  label: string;
  /** Env variable that relocates it. */
  envVar: string;
  path: string;
  /** Set when the directory cannot be created or written. */
  error?: string;
}

/** One local AI CLI (`claude`, `codex`) as probed on PATH, without a model call. */
export interface DoctorAiCliStatus {
  /** Provider id used in `AI_<ROLE>_PROVIDER`, e.g. `claude-cli`. */
  provider: string;
  binary: string;
  installed: boolean;
  version?: string;
  /** Undefined when the CLI cannot tell. */
  loggedIn?: boolean;
  /** Roles whose `AI_<ROLE>_PROVIDER` selects this CLI. */
  selectedRoles: readonly string[];
  /** Shell command that signs the CLI in. */
  loginCommand: string;
}

export interface DoctorDeps {
  health(): Promise<DoctorHealthSnapshot>;
  config(): DoctorConfig;
  /** Directories the server writes (cache, audit log); absent when not probed. */
  storage?(): Promise<DoctorStorageProbe[]>;
  /** Local AI CLIs on PATH with version and login state; absent when not probed. */
  aiClis?(): Promise<readonly DoctorAiCliStatus[]>;
  /** Absent for credential tiers without scopes (GitHub App). */
  scopes?(): Promise<DoctorScopeInspection>;
  /** Names of the project's custom fields; absent when no project can be inspected. */
  projectFieldNames?(projectId: string): Promise<string[]>;
  /** Whether the `agent-registry` branch (or a legacy registry) exists; rejects when unreachable. */
  registryExists?(): Promise<boolean>;
  now?: () => Date;
}

export interface DoctorOptions {
  /** Project whose agent fields to verify. */
  projectId?: string;
}

const LOW_QUOTA_FRACTION = 0.1;
const REQUIRED_SCOPES = ["repo", "project"] as const;

const SEVERITY_ORDER: Record<DoctorSeverity, number> = { critical: 0, warning: 1, info: 2 };

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 200);
}

export class DoctorService {
  constructor(private readonly deps: DoctorDeps) {}

  async run(options: DoctorOptions = {}): Promise<DoctorReport> {
    const findings: DoctorFinding[] = [];
    const checks: Record<DoctorArea, DoctorAreaState> = {
      credentials: "pass",
      "rate-limit": "pass",
      "project-fields": "skipped",
      registry: "skipped",
      events: "pass",
      storage: "pass",
      ai: "pass",
      policy: "pass",
    };
    const config = this.deps.config();

    const health = await this.deps.health();
    await this.checkCredentials(health, findings);
    this.checkRateLimits(health, config, findings);
    const probed = new Set<DoctorArea>();
    await this.checkProjectFields(options.projectId, findings, probed);
    await this.checkRegistry(findings, probed);
    this.checkEvents(config, findings);
    await this.checkStorage(findings);
    await this.checkAi(health, findings);
    this.checkPolicy(config, findings);

    for (const area of Object.keys(checks) as DoctorArea[]) {
      const mine = findings.filter((f) => f.area === area);
      if (mine.some((f) => f.severity === "critical")) checks[area] = "fail";
      else if (mine.some((f) => f.severity === "warning")) checks[area] = "warn";
      else if (probed.has(area)) checks[area] = "pass";
    }

    findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
    const status = findings.some((f) => f.severity === "critical")
      ? "broken"
      : findings.some((f) => f.severity === "warning")
        ? "degraded"
        : "ok";
    return { status, checkedAt: (this.deps.now?.() ?? new Date()).toISOString(), checks, findings };
  }

  private async checkCredentials(
    health: DoctorHealthSnapshot,
    findings: DoctorFinding[]
  ): Promise<void> {
    const github = health.services.github;
    if (!github.connected) {
      findings.push(credentialFailure(github.error));
      return;
    }
    if (github.authentication?.mode === "app-installation" || !this.deps.scopes) return;

    const inspection = await this.deps.scopes();
    if (inspection.status === "known") {
      const granted = new Set(inspection.scopes);
      const missing = REQUIRED_SCOPES.filter((scope) => !granted.has(scope));
      if (missing.length > 0) {
        findings.push({
          id: "credentials.missing-scope",
          severity: "critical",
          area: "credentials",
          message: `The token lacks the ${missing.map((s) => `"${s}"`).join(", ")} scope; project and issue writes will fail.`,
          fix: {
            reason: `Grant the missing scope${missing.length > 1 ? "s" : ""} to the credential.`,
            command: `gh auth refresh -s ${missing.join(",")}`,
          },
        });
      }
    } else if (inspection.status === "rejected") {
      findings.push({
        id: "credentials.rejected",
        severity: "critical",
        area: "credentials",
        message: "GitHub rejected the token when its scopes were inspected (401).",
        fix: { reason: "Sign in again to mint a fresh credential.", command: "auth login" },
      });
    } else if (inspection.status === "unknown") {
      findings.push({
        id: "credentials.scopes-unverifiable",
        severity: "info",
        area: "credentials",
        message:
          "Fine-grained token: scopes cannot be listed. Needed: repository contents/issues/pull requests (write) and Projects (write).",
      });
    }
  }

  private checkRateLimits(
    health: DoctorHealthSnapshot,
    config: DoctorConfig,
    findings: DoctorFinding[]
  ): void {
    const buckets = health.services.github.rateLimits;
    if (!buckets) return;
    const entries = [
      ["core", buckets.core],
      ["graphql", buckets.graphql],
    ] as const;
    for (const [name, bucket] of entries) {
      if (!bucket || bucket.limit <= 0) continue;
      const exhausted = bucket.remaining < config.rateLimitFloor;
      const low = bucket.remaining / bucket.limit < LOW_QUOTA_FRACTION;
      if (!exhausted && !low) continue;
      const reset = bucket.resetAt ? ` Resets at ${bucket.resetAt}.` : "";
      findings.push({
        id: `rate-limit.${name}`,
        severity: exhausted ? "critical" : "warning",
        area: "rate-limit",
        message: `GitHub ${name} quota is ${bucket.remaining}/${bucket.limit}${exhausted ? `, below the floor of ${config.rateLimitFloor}: calls wait for the reset or fail` : ""}.${reset}`,
        fix: {
          reason:
            "Pause bulk work until the window resets; lower fan-out or use a GitHub App token for a larger budget.",
          env: { name: "RATE_LIMIT_FLOOR" },
        },
      });
    }
  }

  private async checkProjectFields(
    projectId: string | undefined,
    findings: DoctorFinding[],
    probed: Set<DoctorArea>
  ): Promise<void> {
    if (!this.deps.projectFieldNames || projectId === undefined) return;
    probed.add("project-fields");
    let names: string[];
    try {
      names = await this.deps.projectFieldNames(projectId);
    } catch (error) {
      findings.push({
        id: "project-fields.unreadable",
        severity: "warning",
        area: "project-fields",
        message: `Could not read the fields of project ${projectId}: ${errorText(error)}`,
        fix: {
          reason: "Verify the project id and that the token has the project scope.",
          nextAction: projectCall("manage_project", { action: "get", projectId }, "read"),
        },
      });
      return;
    }
    const present = new Set(names);
    const missing = Object.values(AGENT_FIELDS).filter((field) => !present.has(field));
    if (missing.length === 0) return;
    findings.push({
      id: "project-fields.missing",
      severity: "warning",
      area: "project-fields",
      message: `Project ${projectId} is missing agent field${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}. Task checkout and heartbeats need them.`,
      fix: {
        reason:
          "Create the missing agent_* fields (additive, existing fields are untouched; needs project admin).",
        nextAction: projectCall("agent_manage", { action: "setup_fields", projectId }, "write"),
      },
    });
  }

  private async checkRegistry(findings: DoctorFinding[], probed: Set<DoctorArea>): Promise<void> {
    if (!this.deps.registryExists) return;
    probed.add("registry");
    try {
      if (await this.deps.registryExists()) return;
      findings.push({
        id: "registry.absent",
        severity: "info",
        area: "registry",
        message: "No agent registry yet. It is created on the first agent registration.",
        fix: {
          reason: "Register the first agent to create the `agent-registry` branch.",
          nextAction: projectCall(
            "agent_work",
            {
              action: "register",
              name: "orchestrator",
              role: "pm",
            },
            "write"
          ),
        },
      });
    } catch (error) {
      findings.push({
        id: "registry.unreachable",
        severity: "critical",
        area: "registry",
        message: `The agent-registry branch could not be reached: ${errorText(error)}`,
        fix: {
          reason:
            "The token needs contents:write on the repository and no branch ruleset may block `agent-registry`; check GITHUB_OWNER/GITHUB_REPO.",
          env: { name: "GITHUB_REPO" },
        },
      });
    }
  }

  private checkEvents(config: DoctorConfig, findings: DoctorFinding[]): void {
    if (!config.eventsEnabled) return;
    if (config.eventsAllowUnauthenticated) {
      const exposed = !isLoopback(config.webhookHost);
      findings.push({
        id: "events.unauthenticated",
        severity: exposed ? "critical" : "warning",
        area: "events",
        message: exposed
          ? `/events/* is unauthenticated and bound to ${config.webhookHost}: anyone who can reach it reads project events.`
          : "/events/* accepts unauthenticated requests (loopback only).",
        fix: {
          reason: "Require a bearer token on /events/*.",
          env: { name: "EVENTS_ALLOW_UNAUTHENTICATED", value: "false" },
        },
      });
    } else if (!config.eventsAuthConfigured) {
      findings.push({
        id: "events.no-auth",
        severity: "warning",
        area: "events",
        message: "No EVENTS_AUTH_TOKEN or OAuth issuer: every /events/* request is refused (503).",
        fix: { reason: "Set a bearer token for /events/*.", env: { name: "EVENTS_AUTH_TOKEN" } },
      });
    }
    if (config.webhookAllowUnsigned) {
      findings.push({
        id: "events.unsigned-webhooks",
        severity: "warning",
        area: "events",
        message: "Unsigned webhook deliveries are accepted: anyone can inject events.",
        fix: { reason: "Sign deliveries with a secret.", env: { name: "WEBHOOK_SECRET" } },
      });
    } else if (!config.webhookSecretConfigured) {
      findings.push({
        id: "events.no-webhook-secret",
        severity: "info",
        area: "events",
        message:
          "No WEBHOOK_SECRET: GitHub webhook deliveries are rejected, so events arrive only from this server's own calls.",
        fix: {
          reason: "Set the secret configured on the GitHub webhook.",
          env: { name: "WEBHOOK_SECRET" },
        },
      });
    }
  }

  private async checkStorage(findings: DoctorFinding[]): Promise<void> {
    if (!this.deps.storage) return;
    for (const probe of await this.deps.storage()) {
      if (probe.error === undefined) continue;
      findings.push({
        id: `storage.${probe.envVar.toLowerCase()}`,
        severity: "critical",
        area: "storage",
        message: `The ${probe.label} directory ${probe.path} cannot be created or written: ${probe.error}`,
        fix: {
          reason: `Point ${probe.envVar} at a writable directory (or fix the permissions on ${probe.path}) and restart.`,
          env: { name: probe.envVar },
        },
      });
    }
  }

  private async checkAi(health: DoctorHealthSnapshot, findings: DoctorFinding[]): Promise<void> {
    const ai = health.services.ai;
    if (!ai.available) {
      findings.push({
        id: "ai.unavailable",
        severity: "info",
        area: "ai",
        message:
          "No AI provider configured: ai_generate, ai_plan and ai_analyze actions will fail. Everything else works.",
        fix: {
          reason: "Set at least one provider key (e.g. ANTHROPIC_API_KEY).",
          env: { name: "ANTHROPIC_API_KEY" },
        },
      });
    } else if (ai.circuitState === "open") {
      findings.push({
        id: "ai.circuit-open",
        severity: "warning",
        area: "ai",
        message:
          "The AI circuit breaker is open after repeated provider failures; AI calls are refused until it half-opens.",
        fix: {
          reason:
            "Check the provider status and API key; the breaker half-opens by itself, then re-check AI availability.",
          nextAction: projectCall("system", { action: "health_check" }, "read"),
        },
      });
    }
    await this.checkAiClis(findings);
  }

  /** Each local AI CLI found on PATH, whether it is signed in, and whether any role uses it. */
  private async checkAiClis(findings: DoctorFinding[]): Promise<void> {
    if (!this.deps.aiClis) return;
    let clis: readonly DoctorAiCliStatus[];
    try {
      clis = await this.deps.aiClis();
    } catch (error) {
      findings.push({
        id: "ai.cli-probe-failed",
        severity: "info",
        area: "ai",
        message: `The local AI CLI probe failed: ${errorText(error)}`,
      });
      return;
    }
    for (const cli of clis) {
      const selected = cli.selectedRoles.length > 0;
      const roles = cli.selectedRoles.map((role) => `AI_${role.toUpperCase()}_PROVIDER`).join(", ");
      if (!cli.installed) {
        if (!selected) continue;
        findings.push({
          id: `ai.cli.${cli.provider}.missing`,
          severity: "warning",
          area: "ai",
          message: `${roles} selects ${cli.provider} but "${cli.binary}" was not found on PATH: those roles' AI calls will fail.`,
          fix: {
            reason: `Install the CLI so it is on PATH, or point ${cli.provider === "claude-cli" ? "CLAUDE_CLI_PATH" : "CODEX_CLI_PATH"} at it.`,
            env: { name: cli.provider === "claude-cli" ? "CLAUDE_CLI_PATH" : "CODEX_CLI_PATH" },
          },
        });
        continue;
      }
      const version = cli.version ? ` ${cli.version}` : "";
      const login =
        cli.loggedIn === true
          ? "logged in"
          : cli.loggedIn === false
            ? "NOT logged in"
            : "login state unknown";
      if (cli.loggedIn === false) {
        findings.push({
          id: `ai.cli.${cli.provider}.not-logged-in`,
          severity: selected ? "warning" : "info",
          area: "ai",
          message: `${cli.provider} (${cli.binary}${version}) is installed but not logged in${selected ? `; ${roles} selects it, so those roles' AI calls will fail` : ""}.`,
          fix: { reason: "Sign the CLI in with your subscription.", command: cli.loginCommand },
        });
      } else if (!selected) {
        findings.push({
          id: `ai.cli.${cli.provider}.not-selected`,
          severity: "info",
          area: "ai",
          message: `${cli.provider} (${cli.binary}${version}) is installed, ${login}, but not selected: AI calls cannot use your subscription until a role opts in.`,
          fix: {
            reason: "Opt a role in to run its AI calls through this CLI (no API key needed).",
            env: { name: "AI_MAIN_PROVIDER", value: cli.provider },
          },
        });
      } else {
        findings.push({
          id: `ai.cli.${cli.provider}.ready`,
          severity: "info",
          area: "ai",
          message: `${cli.provider} (${cli.binary}${version}) is installed, ${login} and selected by ${roles}.`,
        });
      }
    }
  }

  private checkPolicy(config: DoctorConfig, findings: DoctorFinding[]): void {
    if (!config.auditEnabled) {
      findings.push({
        id: "policy.audit-disabled",
        severity: "warning",
        area: "policy",
        message: "The mutation audit log is off: there is no record of who changed what.",
        fix: {
          reason: "Turn the audit log back on.",
          env: { name: "AUDIT_LOG_ENABLED", value: "true" },
        },
      });
    }
    if (config.readOnly) {
      findings.push({
        id: "policy.read-only",
        severity: "info",
        area: "policy",
        message: "Read-only mode is on: every write and destructive action is refused.",
        fix: { reason: "Allow writes.", env: { name: "MCP_READ_ONLY", value: "false" } },
      });
    }
    if (config.denyActions.length > 0) {
      findings.push({
        id: "policy.deny-list",
        severity: "info",
        area: "policy",
        message: `Denied actions: ${config.denyActions.join(", ")}.`,
        fix: { reason: "Edit the deny-list.", env: { name: "MCP_DENY_ACTIONS" } },
      });
    }
  }
}

function projectCall(
  tool: string,
  args: Record<string, unknown>,
  effect: NextAction["effect"]
): NextAction {
  return { tool, args, effect, reason: `doctor fix: ${tool} ${String(args.action)}` };
}

function credentialFailure(
  error: DoctorHealthSnapshot["services"]["github"]["error"]
): DoctorFinding {
  const base = { severity: "critical", area: "credentials" } as const;
  const detail = error ? ` (${error.message})` : "";
  switch (error?.kind) {
    case "not_configured":
      return {
        ...base,
        id: "credentials.not-configured",
        message: "No GitHub credential is available.",
        fix: {
          reason: "Sign in, or provide a token or GitHub App.",
          command: "auth login",
          env: { name: "GITHUB_TOKEN" },
        },
      };
    case "bad_credentials":
      return {
        ...base,
        id: "credentials.bad-credentials",
        message: `GitHub rejected the credential${detail}.`,
        fix: { reason: "Replace the revoked or expired token.", command: "auth login" },
      };
    case "missing_scope":
      return {
        ...base,
        id: "credentials.missing-scope",
        message: `The token lacks a required scope${detail}.`,
        fix: {
          reason: "Grant the repo and project scopes.",
          command: "gh auth refresh -s repo,project",
        },
      };
    case "rate_limited":
      return {
        ...base,
        id: "credentials.rate-limited",
        message: `GitHub is rate limiting this token${detail}.`,
        fix: {
          reason: "Wait for the window to reset; see the rate-limit findings.",
          nextAction: projectCall("system", { action: "health_check" }, "read"),
        },
      };
    case "network":
      return {
        ...base,
        id: "credentials.network",
        message: `GitHub is unreachable${detail}.`,
        fix: {
          reason: "Check connectivity, proxy settings and GitHub status, then re-check.",
          nextAction: projectCall("system", { action: "health_check" }, "read"),
        },
      };
    default:
      return {
        ...base,
        id: "credentials.unknown",
        message: `GitHub connection failed${detail}.`,
        fix: { reason: "Run `auth login` or verify the token.", command: "auth login" },
      };
  }
}
