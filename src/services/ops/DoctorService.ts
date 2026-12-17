import { AGENT_FIELDS } from "../../domain/agent-orchestration-types";
import type { NextAction } from "../../domain/contract/actions";
import { isRepoAllowed, parseRepoRef } from "../../domain/repo-ref";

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

/** A project the owner has: what an operator needs to pick the `PROJECT_ID` to set. */
export interface ProjectCandidate {
  number: number;
  title: string;
  /** The project node id, the value of `PROJECT_ID`. */
  id: string;
  url: string;
  closed: boolean;
}

/** The owner's projects (bounded, newest first) and how many the owner has in all. */
export interface ProjectCandidates {
  projects: ProjectCandidate[];
  totalCount: number;
}

export interface DoctorFinding {
  /** Stable machine id, e.g. `project-fields.missing`. */
  id: string;
  severity: DoctorSeverity;
  area: DoctorArea;
  message: string;
  fix?: DoctorFix;
  /** The owner's projects, when the finding is about a missing or unusable `PROJECT_ID`. */
  candidates?: ProjectCandidate[];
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
  /** The server runs inside a container (changes the advice for CLI-provider fixes). */
  inContainer?: boolean;
  /** The configured `GITHUB_OWNER` / `GITHUB_REPO`. */
  repo?: { owner: string; repo: string };
  /** `GITHUB_REPO_ALLOWLIST` parsed, or the reason it is invalid. */
  repoAllowList?: { entries: readonly string[] } | { error: string };
}

/** MCP sampling as the zero-config AI fallback. */
export interface DoctorAiSampling {
  /** The fallback was registered (no provider key or CLI was configured at start). */
  registered: boolean;
  /** The connected client declares `sampling`, so the fallback can serve now. */
  usable: boolean;
}

/** One directory the server must write to, probed by creating it when absent. */
export interface DoctorStorageProbe {
  /** What lives there, e.g. "event store" or "audit log". */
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
  /** MCP sampling fallback state; absent when not probed. */
  aiSampling?(): DoctorAiSampling;
  /** Absent for credential tiers without scopes (GitHub App). */
  scopes?(): Promise<DoctorScopeInspection>;
  /** Names of the project's custom fields; absent when no project can be inspected. */
  projectFieldNames?(projectId: string): Promise<string[]>;
  /** The configured owner's open projects (bounded); absent when no project can be listed. */
  ownerProjects?(): Promise<ProjectCandidates>;
  /** Whether the `agent-registry` branch (or a legacy registry) exists; rejects when unreachable. */
  registryExists?(): Promise<boolean>;
  /** The operator-set project ids (`PROJECT_ID`, `A2A_PROJECT_ID`); absent when none are checked. */
  configuredProjects?(): readonly { setting: string; projectId: string }[];
  /**
   * Whether a project's owner is inside the project fence (GITHUB_OWNER and the owners of
   * GITHUB_REPO_ALLOWLIST); undefined when the owner cannot be resolved.
   */
  projectFence?(
    projectId: string
  ): Promise<{ allowed: boolean; owner: string; allowedOwners: readonly string[] } | undefined>;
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
    await this.checkAi(health, config, findings);
    this.checkPolicy(config, findings);
    await this.checkProjectFence(findings);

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
    if (!this.deps.projectFieldNames) return;
    if (projectId === undefined) {
      await this.checkProjectIdMissing(findings, probed);
      return;
    }
    probed.add("project-fields");
    let names: string[];
    try {
      names = await this.deps.projectFieldNames(projectId);
    } catch (error) {
      const owned = await this.ownerCandidates();
      findings.push({
        id: "project-fields.unreadable",
        severity: "warning",
        area: "project-fields",
        message: `Could not read the fields of project ${projectId}: ${errorText(error)}${describeCandidates(owned)}`,
        fix: {
          reason: "Verify the project id and that the token has the project scope.",
          nextAction: projectCall("manage_project", { action: "get", projectId }, "read"),
        },
        ...(owned && owned.projects.length > 0 ? { candidates: owned.projects } : {}),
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

  /** The owner's projects, or undefined when they cannot be listed (never fails the doctor). */
  private async ownerCandidates(): Promise<ProjectCandidates | undefined> {
    if (!this.deps.ownerProjects) return undefined;
    try {
      return await this.deps.ownerProjects();
    } catch {
      return undefined;
    }
  }

  /** `PROJECT_ID` is unset: say so, and list the projects it could point at. */
  private async checkProjectIdMissing(
    findings: DoctorFinding[],
    probed: Set<DoctorArea>
  ): Promise<void> {
    if (!this.deps.ownerProjects) return;
    probed.add("project-fields");
    const owned = await this.ownerCandidates();
    const first = owned?.projects[0];
    findings.push({
      id: "project-fields.id-missing",
      severity: "warning",
      area: "project-fields",
      message: `PROJECT_ID is not set, so agent fields cannot be verified and tasks cannot be read.${describeCandidates(owned) || " The projects of the owner could not be listed."}`,
      fix: {
        reason: first
          ? "Set PROJECT_ID to the project the agents work on (the most recently updated is suggested), then restart."
          : "Set PROJECT_ID to the node id of the project the agents work on, then restart.",
        env: first ? { name: "PROJECT_ID", value: first.id } : { name: "PROJECT_ID" },
      },
      ...(owned && owned.projects.length > 0 ? { candidates: owned.projects } : {}),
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

  private async checkAi(
    health: DoctorHealthSnapshot,
    config: DoctorConfig,
    findings: DoctorFinding[]
  ): Promise<void> {
    const ai = health.services.ai;
    const clis = await this.probeAiClis(findings);
    const sampling = this.deps.aiSampling?.();
    const inContainer = config.inContainer === true;
    const selected = (clis ?? []).filter((cli) => cli.selectedRoles.length > 0);
    const cliServes = selected.some((cli) => cli.installed && cli.loggedIn !== false);
    const cliBroken = selected.some((cli) => !cli.installed || cli.loggedIn === false);

    if (sampling?.usable && !cliServes) {
      findings.push({
        id: "ai.sampling-active",
        severity: "info",
        area: "ai",
        message:
          "No provider key or CLI is configured: AI actions are served by the connected client through MCP sampling, which spends that client's model quota.",
      });
    } else if (!ai.available && !cliServes && !cliBroken) {
      if (sampling?.registered) {
        findings.push({
          id: "ai.sampling-unsupported",
          severity: "info",
          area: "ai",
          message:
            "No AI provider is configured. AI actions fall back to MCP sampling, but the connected client does not declare sampling (Claude Code, Codex and omp do not as of 2026-12), so ai_generate, ai_plan and ai_analyze are refused with AI_UNAVAILABLE. Everything else works.",
          fix: {
            reason: aiProviderAdvice(inContainer),
            env: { name: "AI_MAIN_PROVIDER", value: "claude-cli" },
          },
        });
      } else {
        findings.push({
          id: "ai.unavailable",
          severity: "info",
          area: "ai",
          message:
            "No AI provider configured: ai_generate, ai_plan and ai_analyze actions will fail. Everything else works.",
          fix: {
            reason: aiProviderAdvice(inContainer),
            env: { name: "ANTHROPIC_API_KEY" },
          },
        });
      }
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
    if (clis) this.checkAiClis(clis, inContainer, findings);
  }

  /** Probes the local AI CLIs; undefined when not probed or the probe failed (a finding is added). */
  private async probeAiClis(
    findings: DoctorFinding[]
  ): Promise<readonly DoctorAiCliStatus[] | undefined> {
    if (!this.deps.aiClis) return undefined;
    try {
      return await this.deps.aiClis();
    } catch (error) {
      findings.push({
        id: "ai.cli-probe-failed",
        severity: "info",
        area: "ai",
        message: `The local AI CLI probe failed: ${errorText(error)}`,
      });
      return undefined;
    }
  }

  /** Each local AI CLI found on PATH, whether it is signed in, and whether any role uses it. */
  private checkAiClis(
    clis: readonly DoctorAiCliStatus[],
    inContainer: boolean,
    findings: DoctorFinding[]
  ): void {
    for (const cli of clis) {
      const selected = cli.selectedRoles.length > 0;
      const roles = cli.selectedRoles.map((role) => `AI_${role.toUpperCase()}_PROVIDER`).join(", ");
      if (!cli.installed) {
        if (!selected) continue;
        const pathVar = cli.provider === "claude-cli" ? "CLAUDE_CLI_PATH" : "CODEX_CLI_PATH";
        findings.push({
          id: `ai.cli.${cli.provider}.missing`,
          severity: "warning",
          area: "ai",
          message: `${roles} selects ${cli.provider} but "${cli.binary}" was not found on PATH: those roles' AI calls will fail.`,
          fix: {
            reason: inContainer
              ? `This image has no ${cli.binary}. Run the ai-cli image target (docker compose --profile ai up mcp-remote-ai, or docker build --target ai-cli)${cli.provider === "claude-cli" ? ", and put the token from `claude setup-token` in SECRETS_HOST_DIR/CLAUDE_CODE_OAUTH_TOKEN" : ", and sign Codex in with a persisted HOME (`codex login`)"}. Or switch the role to an API key (ANTHROPIC_API_KEY).`
              : `Install the CLI so it is on PATH (${cli.provider === "claude-cli" ? "npm i -g @anthropic-ai/claude-code" : "npm i -g @openai/codex"}), or point ${pathVar} at it. Or switch the role to an API key.`,
            env: { name: pathVar },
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
        const claudeToken = inContainer && cli.provider === "claude-cli";
        findings.push({
          id: `ai.cli.${cli.provider}.not-logged-in`,
          severity: selected ? "warning" : "info",
          area: "ai",
          message: `${cli.provider} (${cli.binary}${version}) is installed but not logged in${selected ? `; ${roles} selects it, so those roles' AI calls will fail` : ""}.`,
          fix: {
            reason: claudeToken
              ? "Run `claude setup-token` on a machine where you are signed in to your subscription and put the token in SECRETS_HOST_DIR/CLAUDE_CODE_OAUTH_TOKEN (mounted at /run/secrets)."
              : "Sign the CLI in with your subscription.",
            command: claudeToken ? "claude setup-token" : cli.loginCommand,
          },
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

  private checkRepoAllowList(config: DoctorConfig, findings: DoctorFinding[]): void {
    const list = config.repoAllowList;
    if (!list) return;
    if ("error" in list) {
      findings.push({
        id: "policy.allowlist-invalid",
        severity: "warning",
        area: "policy",
        message: `${list.error} Calls that name another repository are refused until it is fixed.`,
        fix: {
          reason: "Use comma-separated 'owner/repo' or 'owner/*' entries.",
          env: { name: "GITHUB_REPO_ALLOWLIST" },
        },
      });
      return;
    }
    if (list.entries.length === 0) return;
    const configured = config.repo
      ? parseRepoRef(`${config.repo.owner}/${config.repo.repo}`)
      : undefined;
    if (!configured) {
      findings.push({
        id: "policy.allowlist-no-default",
        severity: "warning",
        area: "policy",
        message:
          "GITHUB_REPO_ALLOWLIST is set but GITHUB_OWNER/GITHUB_REPO is not a valid owner/repo: calls that omit `repo` have no default to fall back on.",
        fix: { reason: "Set the default repository.", env: { name: "GITHUB_REPO" } },
      });
      return;
    }
    const redundant = list.entries.filter((entry) => isRepoAllowed([entry], configured));
    if (redundant.length === list.entries.length) {
      findings.push({
        id: "policy.allowlist-redundant",
        severity: "info",
        area: "policy",
        message: `GITHUB_REPO_ALLOWLIST (${list.entries.join(", ")}) only covers ${configured.owner}/${configured.repo}, which is always allowed: no other repository can be targeted.`,
        fix: {
          reason: "Add the extra repositories (or owner/*) a call may target, or unset it.",
          env: { name: "GITHUB_REPO_ALLOWLIST" },
        },
      });
    }
  }

  /** A configured project owned outside the fence is refused on every call: say so, with the fix. */
  private async checkProjectFence(findings: DoctorFinding[]): Promise<void> {
    const { configuredProjects, projectFence } = this.deps;
    if (!configuredProjects || !projectFence) return;
    for (const { setting, projectId } of configuredProjects()) {
      let verdict: Awaited<ReturnType<typeof projectFence>>;
      try {
        verdict = await projectFence(projectId);
      } catch {
        continue; // owner unresolvable (offline, no access): nothing to judge
      }
      if (!verdict || verdict.allowed) continue;
      findings.push({
        id: `policy.project-outside-fence.${setting.toLowerCase()}`,
        severity: "warning",
        area: "policy",
        message: `${setting} ${projectId} is owned by ${verdict.owner}, outside the allowed owners (${verdict.allowedOwners.join(", ")}): every call that uses it is refused PROJECT_NOT_ALLOWED.`,
        fix: {
          reason: `Add ${verdict.owner} to GITHUB_REPO_ALLOWLIST (as '${verdict.owner}/*') or point ${setting} at a project owned by GITHUB_OWNER.`,
          env: { name: "GITHUB_REPO_ALLOWLIST" },
        },
      });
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
    this.checkRepoAllowList(config, findings);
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

/** How to get AI actions working when nothing can serve them yet. */
function aiProviderAdvice(inContainer: boolean): string {
  return inContainer
    ? "Set a provider key (e.g. ANTHROPIC_API_KEY), or use your subscription: run the ai-cli image target (docker compose --profile ai up mcp-remote-ai), set AI_MAIN_PROVIDER=claude-cli and put the token from `claude setup-token` in SECRETS_HOST_DIR/CLAUDE_CODE_OAUTH_TOKEN."
    : "Set a provider key (e.g. ANTHROPIC_API_KEY), or use your subscription with AI_MAIN_PROVIDER=claude-cli or codex-cli (the CLI must be installed and signed in).";
}

/** The sentence that says what the `candidates` of a finding are; empty when the projects are unknown. */
function describeCandidates(owned: ProjectCandidates | undefined): string {
  if (!owned) return "";
  if (owned.projects.length === 0) return " The owner has no open projects.";
  return ` Open projects of the owner (${owned.projects.length} of ${owned.totalCount}, most recently updated first) are in the finding's candidates.`;
}

/** One line per candidate: number, title, the `PROJECT_ID` to set, url. */
export function candidateLine(project: ProjectCandidate): string {
  return `#${project.number} ${project.title}  PROJECT_ID=${project.id}  ${project.url}${project.closed ? "  (closed)" : ""}`;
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
