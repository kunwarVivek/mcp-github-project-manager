import { join, resolve } from "node:path";
import * as dotenv from "dotenv";
import { parseCommandLineArgs } from "./cli";
import { DEFAULT_AGENT_BUDGET_TOKENS } from "./domain/agent-orchestration-types";
import { validateConfig, validateConfigWarnings } from "./domain/config-schema";
import type { RepoAllowList } from "./domain/repo-ref";
import { RepoAllowListSchema } from "./domain/repo-ref";
import { readGitHubAppCredentials } from "./infrastructure/github/auth/appCredentials";
import type { GitHubAppCredentials } from "./infrastructure/github/auth/credentials";
import { GhTokenSource } from "./infrastructure/github/auth/gh/GhTokenSource";
import type { ConfiguredGitHubToken } from "./infrastructure/github/auth/selectGitHubAuth";
import { redactSecretPatterns } from "./infrastructure/logger/redaction";
import {
  createDefaultSecretResolver,
  isGhCliFallbackAllowed,
  readSecretFromTier,
  resolveSecretWithSource,
} from "./infrastructure/secrets/SecretProvider";
import {
  DEFAULT_TOOL_PRESET,
  parseToolPreset,
  TOOL_PRESETS,
  type ToolPreset,
} from "./infrastructure/tools/compound/tool-presets";

// Parse command line arguments only if not in test environment
const cliOptions =
  process.env.NODE_ENV === "test"
    ? { verbose: false, envFile: undefined, token: undefined, owner: undefined, repo: undefined }
    : parseCommandLineArgs();

// Load environment variables from .env file
const envPath = cliOptions.envFile
  ? resolve(process.cwd(), cliOptions.envFile)
  : join(process.cwd(), ".env");

// `quiet` is mandatory, not cosmetic: dotenv v17 prints an "injected env"
// banner to STDOUT, which corrupts the JSON-RPC stream this server speaks over
// stdio and drops the MCP client before the first response.
dotenv.config({ path: envPath, quiet: true });

if (cliOptions.verbose) {
  process.stderr.write(`Loading environment from: ${envPath}\n`);
}

// Secret resolution layers file-mounted secrets (SECRETS_DIR, e.g. Docker/k8s
// /run/secrets) ahead of environment variables. Created after dotenv so a
// SECRETS_DIR set in .env is honored. See infrastructure/secrets/SecretProvider.
const secretResolver = createDefaultSecretResolver();

/**
 * Configuration keys that participate in secret resolution (CLI flag →
 * SECRETS_DIR file → environment variable).
 */
const RESOLVED_CONFIG_KEYS = [
  "GITHUB_OWNER",
  "GITHUB_REPO",
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_APP_INSTALLATION_ID",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GOOGLE_API_KEY",
  "PERPLEXITY_API_KEY",
  "AI_MAIN_API_KEY",
  "AI_RESEARCH_API_KEY",
  "AI_FALLBACK_API_KEY",
  "AI_PRD_API_KEY",
  "AI_EMBEDDING_API_KEY",
  "GOOGLE_VERTEX_PROJECT",
  "WEBHOOK_SECRET",
  "EVENTS_AUTH_TOKEN",
] as const;

/**
 * Snapshot of configuration as the server will actually see it.
 *
 * Startup validation has to run against *resolved* values. Validating raw
 * `process.env` meant a token mounted only at `$SECRETS_DIR/GITHUB_TOKEN` failed
 * the required-field check and the process exited before the file provider was
 * ever consulted — making SECRETS_DIR unusable for the very values it exists for.
 */
function buildResolvedEnv(): Record<string, string | undefined> {
  const resolved: Record<string, string | undefined> = { ...process.env };
  for (const key of RESOLVED_CONFIG_KEYS) {
    const value = secretResolver.resolve(key);
    if (value !== undefined) {
      resolved[key] = value;
    }
  }
  // CLI flags outrank both file-mounted secrets and environment variables.
  if (cliOptions.owner) resolved.GITHUB_OWNER = cliOptions.owner;
  if (cliOptions.repo) resolved.GITHUB_REPO = cliOptions.repo;
  return resolved;
}

// Validate configuration at startup (skip in test environment)
if (process.env.NODE_ENV !== "test") {
  const resolvedEnv = buildResolvedEnv();
  try {
    validateConfig(resolvedEnv);
  } catch (error) {
    process.stderr.write(`[CONFIG] ${redactSecretPatterns((error as Error).message)}\n`);
    process.exit(1);
  }
  for (const w of validateConfigWarnings(resolvedEnv)) {
    process.stderr.write(`[CONFIG WARNING] ${redactSecretPatterns(w)}\n`);
  }
}

/**
 * Resolve a secret/config value fresh from the secret chain (file → env).
 * Reading at call time (rather than a frozen startup const) lets callers observe
 * rotated secrets when the mounted file changes.
 */
export function getSecret(name: string): string | undefined {
  return secretResolver.resolve(name);
}

/**
 * Get a required configuration value from command line args or environment variables
 * @param name Environment variable name
 * @param cliValue Optional CLI argument value
 * @returns The configuration value
 * @throws Error if the value is not found
 */
export function getConfigValue(name: string, cliValue?: string): string {
  // First check CLI arguments
  if (cliValue) {
    return cliValue;
  }

  // Then check the secret chain (file-mounted secrets, then environment vars)
  const value = secretResolver.resolve(name);
  if (!value) {
    throw new Error(
      `${name} is required. Provide it via command line argument (--${name.toLowerCase()}), environment variable, or a mounted secret (SECRETS_DIR).`
    );
  }
  return value;
}

/**
 * Get an optional configuration value with a default
 * @param name Environment variable name
 * @param defaultValue Default value if not found
 * @param cliValue Optional CLI argument value
 * @returns The configuration value or default
 */
export function getOptionalConfigValue(
  name: string,
  defaultValue: string,
  cliValue?: string
): string {
  // First check CLI arguments
  if (cliValue) {
    return cliValue;
  }

  // Then check the secret chain (file-mounted secrets, then environment vars)
  return secretResolver.resolve(name) || defaultValue;
}

/**
 * Get a boolean configuration value
 * @param name Environment variable name
 * @param defaultValue Default value if not found
 * @returns The boolean configuration value
 */
export function getBooleanConfigValue(name: string, defaultValue: boolean): boolean {
  // Resolve through the secret chain so SECRETS_DIR works for flags too, not
  // only for string values.
  const value = secretResolver.resolve(name);
  if (!value) {
    return defaultValue;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === "true" || normalized === "1";
}

/**
 * Get a numeric configuration value
 * @param name Environment variable name
 * @param defaultValue Default value if not found
 * @returns The numeric configuration value
 */
export function getNumericConfigValue(name: string, defaultValue: number): number {
  // Resolve through the secret chain (see getBooleanConfigValue).
  const value = secretResolver.resolve(name);
  if (!value) {
    return defaultValue;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? defaultValue : parsed;
}

// Export configuration values with CLI arguments taking precedence over environment variables.
// Under NODE_ENV=test the credential chain (getSecret, gh auth fallback) is skipped and
// values are hardcoded to safe test defaults — preserving hermetic unit-test isolation.
// The ONE exception: when E2E_REAL_API=true is set explicitly, real env vars are honored
// so live E2E suites that spawn the server as a subprocess can pass real credentials.
const isTestEnv = process.env.NODE_ENV === "test";
const isRealE2E = process.env.E2E_REAL_API === "true";
export const GITHUB_OWNER = isTestEnv
  ? isRealE2E
    ? process.env.GITHUB_OWNER || "test-owner"
    : "test-owner"
  : getConfigValue("GITHUB_OWNER", cliOptions.owner);
export const GITHUB_REPO = isTestEnv
  ? isRealE2E
    ? process.env.GITHUB_REPO || "test-repo"
    : "test-repo"
  : getConfigValue("GITHUB_REPO", cliOptions.repo);

/**
 * Extra repositories a call may target besides the configured one:
 * `GITHUB_REPO_ALLOWLIST`, comma-separated `owner/repo` or `owner/*` entries.
 * Read fresh each call. Unset = only the configured repository. A malformed
 * entry throws, naming the setting, rather than silently widening or narrowing access.
 */
export function getRepoAllowList(): RepoAllowList {
  const raw = getOptionalConfigValue("GITHUB_REPO_ALLOWLIST", "");
  const entries = raw
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
  const parsed = RepoAllowListSchema.safeParse(entries);
  if (!parsed.success) {
    throw new Error(
      `GITHUB_REPO_ALLOWLIST is invalid: ${parsed.error.issues.map((i) => i.message).join("; ")}. Use comma-separated 'owner/repo' or 'owner/*' entries.`
    );
  }
  return parsed.data;
}

// GitHub credential inputs. The credential itself is never exported as a module
// constant: it is resolved on demand by `resolveGitHubAuth()` so a token rotated
// on disk or an `auth login` performed after start is picked up. These accessors
// expose the individual tiers so the resolver can report the true source.

/** The `--token` CLI flag, when supplied. */
export function getCliGitHubToken(): string | undefined {
  return cliOptions.token || undefined;
}

/**
 * The tier currently supplying `GITHUB_TOKEN` (`SECRETS_DIR` file, then env var).
 * Its `read()` goes back to that tier on every call, so rotation is observed.
 */
export function getConfiguredGitHubToken(): ConfiguredGitHubToken | undefined {
  const found = resolveSecretWithSource("GITHUB_TOKEN");
  if (!found) return undefined;
  const { source } = found;
  return { source, read: () => readSecretFromTier("GITHUB_TOKEN", source) };
}

/** The gh account to read the token of (`GH_CLI_USER`); unset = gh's active account. */
export function getGhCliUser(): string | undefined {
  return getOptionalConfigValue("GH_CLI_USER", "") || undefined;
}

const ghTokenSource = new GhTokenSource({ user: getGhCliUser });

/**
 * The GitHub CLI token source (60 s TTL, re-read on a 401), or undefined when
 * the fallback is disabled (GH_CLI_TOKEN_FALLBACK=false, NODE_ENV=test).
 */
export function getGhCliTokenSource(): GhTokenSource | undefined {
  return isGhCliFallbackAllowed() ? ghTokenSource : undefined;
}

// GitHub App installation auth (optional). When all three are present the
// server authenticates as the App installation instead of using a PAT.
// A PAT remains the default and documented path.
export const GITHUB_APP_ID = getOptionalConfigValue("GITHUB_APP_ID", "");
export const GITHUB_APP_PRIVATE_KEY = getOptionalConfigValue("GITHUB_APP_PRIVATE_KEY", "");
export const GITHUB_APP_INSTALLATION_ID = getOptionalConfigValue("GITHUB_APP_INSTALLATION_ID", "");

/** GitHub App credentials, or undefined when the App is not fully configured. */
export function getGitHubAppCredentials(): GitHubAppCredentials | undefined {
  return readGitHubAppCredentials((name) => getOptionalConfigValue(name, ""));
}

// Event-store storage
export const CACHE_DIRECTORY = getOptionalConfigValue("CACHE_DIRECTORY", ".mcp-cache");

// Agent orchestration — auto-reclaim scheduler
// The scheduler is a server-side background sweep that detects agents whose
// heartbeat has gone stale (crashed/disconnected harnesses) and reclaims their
// tasks back to the unclaimed pool, then flags the agent offline. This is what
// makes the swarm self-healing: one crash no longer blocks a task forever.
//
// Note: the sweep never bootstraps the registry — it probes with
// AgentStore.registryExists() and returns early when neither the registry branch
// nor a legacy registry issue exists, so a repo that never opted into the agent
// layer is not mutated. Disable
// entirely with AGENT_RECLAIM_ENABLED=false or AGENT_RECLAIM_INTERVAL_MS=0.
export const AGENT_RECLAIM_ENABLED = getBooleanConfigValue("AGENT_RECLAIM_ENABLED", true);
export const AGENT_RECLAIM_INTERVAL_MS = getNumericConfigValue("AGENT_RECLAIM_INTERVAL_MS", 300000); // 5 min; 0 = disabled
// Copilot coding agent as an external worker: agent_manage delegate_to_copilot / copilot_status.
// Off by default; when off both actions refuse with COPILOT_DISABLED.
export const COPILOT_AGENT_ENABLED = getBooleanConfigValue("COPILOT_AGENT_ENABLED", false);

// Event system configuration
export const WEBHOOK_SECRET = getOptionalConfigValue("WEBHOOK_SECRET", "");
// Security: webhook signature validation fails closed by default. When no
// WEBHOOK_SECRET is set, incoming webhooks are rejected. Set this to true ONLY
// in trusted local/dev environments to accept unsigned webhooks.
export const WEBHOOK_ALLOW_UNSIGNED = getBooleanConfigValue("WEBHOOK_ALLOW_UNSIGNED", false);
export const HTTP_PORT = getNumericConfigValue("HTTP_PORT", 3001);
export const SSE_ENABLED = getBooleanConfigValue("SSE_ENABLED", true);
// Remote MCP: serve the same tools over stateless Streamable HTTP at POST /mcp on the
// HTTP listener (inbound auth required). Off by default; starts the HTTP server.
export const MCP_HTTP_ENABLED = getBooleanConfigValue("MCP_HTTP_ENABLED", false);
// AG-UI: stream dashboard state (snapshot, JSON Patch deltas, domain events) to a UI at
// POST /agui on the HTTP listener (inbound auth required). Off by default; starts the HTTP server.
export const AGUI_ENABLED = getBooleanConfigValue("AGUI_ENABLED", false);
// Events arriving within this window share one state recomputation (ms).
export const AGUI_DEBOUNCE_MS = getNumericConfigValue("AGUI_DEBOUNCE_MS", 500);
// While someone watches, recompute at this period even without events (ms). 0 = events only.
export const AGUI_REFRESH_MS = getNumericConfigValue("AGUI_REFRESH_MS", 0);
// SSE keep-alive comment period (ms).
export const AGUI_KEEPALIVE_MS = getNumericConfigValue("AGUI_KEEPALIVE_MS", 15000);
// Events buffered for a slow viewer before it is resynchronized with a fresh snapshot.
export const AGUI_MAX_QUEUE = getNumericConfigValue("AGUI_MAX_QUEUE", 100);
// A2A v1 server adapter: publishes /.well-known/agent-card.json (public) and POST /a2a (JSON-RPC,
// inbound auth) over the task pool. Off by default; starts the HTTP server. Needs A2A_PROJECT_ID.
export const A2A_ENABLED = getBooleanConfigValue("A2A_ENABLED", false);
// The GitHub Project (v2 node id, `PVT_...`) whose items are the A2A task pool.
export const A2A_PROJECT_ID = getOptionalConfigValue("A2A_PROJECT_ID", "");
// Label put on every issue created through A2A SendMessage.
export const A2A_TASK_LABEL = getOptionalConfigValue("A2A_TASK_LABEL", "a2a");
// Public base URL of this server, published in the agent card (default http://HTTP_HOST:HTTP_PORT).
export const A2A_PUBLIC_URL = getOptionalConfigValue("A2A_PUBLIC_URL", "");
// Dashboard: the read-only JSON API under /api/v1 (and /ui when the UI is built) on the HTTP
// listener, inbound auth required. Off by default; starts the HTTP server.
export const DASHBOARD_ENABLED = getBooleanConfigValue("DASHBOARD_ENABLED", false);
export const EVENT_RETENTION_DAYS = getNumericConfigValue("EVENT_RETENTION_DAYS", 7);
export const MAX_EVENTS_IN_MEMORY = getNumericConfigValue("MAX_EVENTS_IN_MEMORY", 1000);
// Overall budget for a graceful shutdown (drain, HTTP close, cleanup); the process exits when it runs out.
export const SHUTDOWN_DEADLINE_MS = getNumericConfigValue("SHUTDOWN_DEADLINE_MS", 10_000);
// The default GitHub Project (v2 node id, `PVT_...`): every project-scoped action uses it when
// `projectId` is omitted, and the preventive push watches it (the push stays off without it).
export const PROJECT_ID = getOptionalConfigValue("PROJECT_ID", "");
// Preventive push: every INSIGHT_PUSH_INTERVAL_MS the server recomputes insights and publishes
// `insight.raised` / `insight.worsened` / `insight.resolved` events for new, worsened or resolved ones.
// On by default (every 5 minutes) when a default project exists to watch; 0 = off.
export const INSIGHT_PUSH_INTERVAL_MS = getNumericConfigValue(
  "INSIGHT_PUSH_INTERVAL_MS",
  PROJECT_ID ? 300_000 : 0
);
// Weakest severity the push announces (`low`, `medium`, `high`, `critical`); weaker insights stay
// on the pull side (`insights.list`).
export const INSIGHT_PUSH_MIN_SEVERITY = getOptionalConfigValue(
  "INSIGHT_PUSH_MIN_SEVERITY",
  "high"
);
// Daily history: every HISTORY_DIGEST_INTERVAL_MS the server records today's digest of PROJECT_ID
// on the registry branch (written once per UTC day). 0 = off.
export const HISTORY_DIGEST_INTERVAL_MS = getNumericConfigValue(
  "HISTORY_DIGEST_INTERVAL_MS",
  3_600_000
);
export const HTTP_TIMEOUT_MS = getNumericConfigValue("HTTP_TIMEOUT_MS", 5000);
export const HTTP_ALLOWED_ORIGINS = getOptionalConfigValue("HTTP_ALLOWED_ORIGINS", "");
export const HTTP_RATE_LIMIT = getNumericConfigValue("HTTP_RATE_LIMIT", 100);
export const HTTP_RATE_WINDOW_MS = getNumericConfigValue("HTTP_RATE_WINDOW_MS", 60000);
// Network exposure: the HTTP server binds loopback by default. Set HTTP_HOST=0.0.0.0
// (or a specific interface) explicitly to accept external traffic, e.g. GitHub webhook
// deliveries or remote SSE clients.
export const HTTP_HOST = getOptionalConfigValue("HTTP_HOST", "127.0.0.1");
// Comma-separated exact IPs of reverse proxies whose X-Forwarded-For header is trusted
// for client-address resolution (rate limiting, audit log). Empty = never trust
// X-Forwarded-For; the socket peer address is used.
export const HTTP_TRUSTED_PROXIES = getOptionalConfigValue("HTTP_TRUSTED_PROXIES", "");

// --- Inbound HTTP authentication (/events/*) -------------------------------
// The events surface fails closed: with neither an EVENTS_AUTH_TOKEN nor an OAuth
// issuer configured, every /events/* request is rejected (503 "Events API disabled")
// unless EVENTS_ALLOW_UNAUTHENTICATED=true (trusted local/dev only; logs a warning).
// POST /webhooks/github is unaffected: it is authenticated by its HMAC signature.
//   EVENTS_AUTH_TOKEN      static shared bearer token (compared in constant time);
//                          read through getSecret() at request time so a rotated
//                          SECRETS_DIR file takes effect without a restart
//   OAUTH_ISSUER           authorization server issuer; enables OAuth 2.1 resource-server mode
//   OAUTH_AUDIENCE         resource identifier tokens must be minted for (required with OAUTH_ISSUER)
//   OAUTH_JWKS_URI         optional JWKS endpoint; discovered from the issuer when unset
//   OAUTH_REQUIRED_SCOPES  space-separated scopes every token must carry
//   OAUTH_RESOURCE_URL     public URL of this server, published as RFC 9728 `resource`
//                          (defaults to OAUTH_AUDIENCE when that is a URL)
export const EVENTS_ALLOW_UNAUTHENTICATED = getBooleanConfigValue(
  "EVENTS_ALLOW_UNAUTHENTICATED",
  false
);
export const OAUTH_ISSUER = getOptionalConfigValue("OAUTH_ISSUER", "");
export const OAUTH_AUDIENCE = getOptionalConfigValue("OAUTH_AUDIENCE", "");
export const OAUTH_JWKS_URI = getOptionalConfigValue("OAUTH_JWKS_URI", "");
export const OAUTH_REQUIRED_SCOPES = getOptionalConfigValue("OAUTH_REQUIRED_SCOPES", "");
export const OAUTH_RESOURCE_URL = getOptionalConfigValue("OAUTH_RESOURCE_URL", "");
// Scope an OAuth token must carry, on top of the read scopes, for a dashboard write
// (insight ack/snooze/unsnooze). The shared EVENTS_AUTH_TOKEN always may write.
export const DASHBOARD_WRITE_SCOPE =
  getOptionalConfigValue("DASHBOARD_WRITE_SCOPE", "dashboard:write").trim() || "dashboard:write";
// --- end inbound HTTP authentication ----------------------------------------

// Mutation audit log (JSONL file). On by default; AUDIT_LOG_ENABLED=false turns it off.
export const AUDIT_LOG_ENABLED = getBooleanConfigValue("AUDIT_LOG_ENABLED", true);
export const DEFAULT_AUDIT_LOG_PATH = ".mcp-audit/mutations.jsonl";
export const AUDIT_LOG_PATH = getOptionalConfigValue("AUDIT_LOG_PATH", DEFAULT_AUDIT_LOG_PATH);

// Permission policy enforced by the tool dispatcher (see domain/policy.ts).
//   MCP_READ_ONLY=true            refuse every write and destructive action
//   MCP_DENY_ACTIONS="a.b,c.*"    refuse named actions ("tool.action" or "tool.*"), comma-separated
export const MCP_READ_ONLY = getBooleanConfigValue("MCP_READ_ONLY", false);
export const MCP_DENY_ACTIONS = getOptionalConfigValue("MCP_DENY_ACTIONS", "");

// Principals (authenticated `sub`s of remote `/mcp` callers) that may act as ANY agent.
// Every other remote caller may act only as agents it registered itself. Comma-separated;
// read fresh on each call. stdio is a single trusted caller and is unaffected.
export function getRemoteOrchestratorPrincipals(): string[] {
  return getOptionalConfigValue("REMOTE_ORCHESTRATOR_PRINCIPALS", "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

// Most tokens a remote caller that is not an orchestrator may grant a NEW agent identity through
// `agent_work register budgetTokens` (default: the standard agent budget). Orchestrator
// principals and stdio (the operator) are not capped; `set_budget` is theirs alone.
export function getAgentRegisterBudgetCapTokens(): number {
  const parsed = Number.parseInt(
    getOptionalConfigValue("AGENT_REGISTER_BUDGET_CAP_TOKENS", String(DEFAULT_AGENT_BUDGET_TOKENS)),
    10
  );
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_AGENT_BUDGET_TOKENS;
}

// Aggregate token ceiling of one remote principal across every agent it owns (default: 4 times
// the register cap). Without it a principal whose agent hit its hard stop registers `worker-2`
// for a fresh budget, without limit. Orchestrator principals and stdio are not subject to it.
export function getPrincipalBudgetTokens(): number {
  const fallback = 4 * getAgentRegisterBudgetCapTokens();
  const parsed = Number.parseInt(getOptionalConfigValue("PRINCIPAL_BUDGET_TOKENS", ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Most live (registered, not deregistered) agents one remote principal may own. Resuming an
// existing identity is not a new agent. Orchestrator principals and stdio are not subject to it.
export const DEFAULT_PRINCIPAL_MAX_AGENTS = 10;
export function getPrincipalMaxAgents(): number {
  const parsed = Number.parseInt(
    getOptionalConfigValue("PRINCIPAL_MAX_AGENTS", String(DEFAULT_PRINCIPAL_MAX_AGENTS)),
    10
  );
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_PRINCIPAL_MAX_AGENTS;
}

// OpenTelemetry export. Tracing export is active only when an endpoint is set.
export const OTEL_EXPORTER_OTLP_ENDPOINT = getOptionalConfigValue(
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  ""
);
export const OTEL_SERVICE_NAME = getOptionalConfigValue(
  "OTEL_SERVICE_NAME",
  "mcp-github-project-manager"
);

// GitHub GraphQL rate-limit floor: below this many remaining points, callers back off.
export const RATE_LIMIT_FLOOR = getNumericConfigValue("RATE_LIMIT_FLOOR", 100);

// AI Provider configuration
export const ANTHROPIC_API_KEY = getOptionalConfigValue("ANTHROPIC_API_KEY", "");
export const OPENAI_API_KEY = getOptionalConfigValue("OPENAI_API_KEY", "");
export const GOOGLE_API_KEY = getOptionalConfigValue("GOOGLE_API_KEY", "");
export const PERPLEXITY_API_KEY = getOptionalConfigValue("PERPLEXITY_API_KEY", "");

// Google Vertex AI (Gemini via Application Default Credentials).
// No key material lives in our config: the SDK discovers credentials through
// google-auth-library ADC (GOOGLE_APPLICATION_CREDENTIALS file, gcloud user
// ADC, or the metadata server / workload identity). Read at call time so the
// project can be set or rotated without re-importing this module.
export const DEFAULT_GOOGLE_VERTEX_LOCATION = "us-central1";
export const getGoogleVertexProject = (): string =>
  getOptionalConfigValue("GOOGLE_VERTEX_PROJECT", "").trim();
export const getGoogleVertexLocation = (): string =>
  getOptionalConfigValue("GOOGLE_VERTEX_LOCATION", DEFAULT_GOOGLE_VERTEX_LOCATION).trim() ||
  DEFAULT_GOOGLE_VERTEX_LOCATION;

// AI Model configuration
export const AI_MAIN_MODEL = getOptionalConfigValue("AI_MAIN_MODEL", "");
export const AI_RESEARCH_MODEL = getOptionalConfigValue("AI_RESEARCH_MODEL", "");
export const AI_FALLBACK_MODEL = getOptionalConfigValue("AI_FALLBACK_MODEL", "");
export const AI_PRD_MODEL = getOptionalConfigValue("AI_PRD_MODEL", "");

// Per-role AI provider configuration (overrides globals)
// Each role can independently use a different provider, API key, and endpoint.
// Provider types: anthropic, openai, google, perplexity, openai-compatible
// "openai-compatible" works with any OpenAI-protocol endpoint:
// OpenRouter, Together, Groq, Ollama, LM Studio, Azure OpenAI, etc.
export const AI_MAIN_PROVIDER = getOptionalConfigValue("AI_MAIN_PROVIDER", "");
export const AI_MAIN_API_KEY = getOptionalConfigValue("AI_MAIN_API_KEY", "");
export const AI_MAIN_BASE_URL = getOptionalConfigValue("AI_MAIN_BASE_URL", "");
export const AI_RESEARCH_PROVIDER = getOptionalConfigValue("AI_RESEARCH_PROVIDER", "");
export const AI_RESEARCH_API_KEY = getOptionalConfigValue("AI_RESEARCH_API_KEY", "");
export const AI_RESEARCH_BASE_URL = getOptionalConfigValue("AI_RESEARCH_BASE_URL", "");
export const AI_FALLBACK_PROVIDER = getOptionalConfigValue("AI_FALLBACK_PROVIDER", "");
export const AI_FALLBACK_API_KEY = getOptionalConfigValue("AI_FALLBACK_API_KEY", "");
export const AI_FALLBACK_BASE_URL = getOptionalConfigValue("AI_FALLBACK_BASE_URL", "");
export const AI_PRD_PROVIDER = getOptionalConfigValue("AI_PRD_PROVIDER", "");
export const AI_PRD_API_KEY = getOptionalConfigValue("AI_PRD_API_KEY", "");
export const AI_PRD_BASE_URL = getOptionalConfigValue("AI_PRD_BASE_URL", "");

// AI Task Generation configuration
export const MAX_TASKS_PER_PRD = getNumericConfigValue("MAX_TASKS_PER_PRD", 50);
export const DEFAULT_COMPLEXITY_THRESHOLD = getNumericConfigValue(
  "DEFAULT_COMPLEXITY_THRESHOLD",
  7
);
export const MAX_SUBTASK_DEPTH = getNumericConfigValue("MAX_SUBTASK_DEPTH", 3);
export const AUTO_EFFORT_ESTIMATION = getBooleanConfigValue("AUTO_EFFORT_ESTIMATION", true);

// Enhanced Task Generation configuration
export const ENHANCED_TASK_GENERATION = getBooleanConfigValue("ENHANCED_TASK_GENERATION", true);
export const AUTO_CREATE_TRACEABILITY = getBooleanConfigValue("AUTO_CREATE_TRACEABILITY", true);
export const AUTO_GENERATE_USE_CASES = getBooleanConfigValue("AUTO_GENERATE_USE_CASES", true);
export const AUTO_CREATE_LIFECYCLE = getBooleanConfigValue("AUTO_CREATE_LIFECYCLE", true);
export const ENHANCED_CONTEXT_LEVEL = getOptionalConfigValue("ENHANCED_CONTEXT_LEVEL", "standard"); // minimal, standard, full
export const INCLUDE_BUSINESS_CONTEXT = getBooleanConfigValue("INCLUDE_BUSINESS_CONTEXT", false); // Default: traceability only
export const INCLUDE_TECHNICAL_CONTEXT = getBooleanConfigValue("INCLUDE_TECHNICAL_CONTEXT", false); // Default: traceability only
export const INCLUDE_IMPLEMENTATION_GUIDANCE = getBooleanConfigValue(
  "INCLUDE_IMPLEMENTATION_GUIDANCE",
  false
); // Default: traceability only

// GitHub AI Integration
export const AUTO_CREATE_PROJECT_FIELDS = getBooleanConfigValue("AUTO_CREATE_PROJECT_FIELDS", true);
export const AI_BATCH_SIZE = getNumericConfigValue("AI_BATCH_SIZE", 10);
// Per-session token budget for the AI task pipeline (0 = unlimited).
export const AI_SESSION_TOKEN_LIMIT = Math.max(
  0,
  getNumericConfigValue("AI_SESSION_TOKEN_LIMIT", 0)
);

// Export CLI options for use in other modules

// Logging configuration
export const LOG_FORMAT = getOptionalConfigValue("LOG_FORMAT", "text"); // 'text' | 'json'
export const LOG_LEVEL = getOptionalConfigValue("LOG_LEVEL", "info"); // debug, info, warn, error
export const CLI_OPTIONS = cliOptions;

// MCP tool exposure configuration
// Controls which compound tool groups are exposed to MCP clients.
// Values: 'all' (default) or comma-separated list of: core, ai, agents, events, system
export const MCP_TOOL_GROUPS = getOptionalConfigValue("MCP_TOOL_GROUPS", "all");

// Role preset: which tools a connection lists (stdio, and the default for a remote
// session that sends no `?preset=`). Values: worker | reviewer | orchestrator | pm | exec | all.
// Combines with MCP_TOOL_GROUPS by intersection. See ADR-022.
const rawToolPreset = getOptionalConfigValue("MCP_TOOL_PRESET", DEFAULT_TOOL_PRESET);
const parsedToolPreset = parseToolPreset(rawToolPreset);
if (!parsedToolPreset) {
  throw new Error(
    `MCP_TOOL_PRESET="${rawToolPreset}" is not a preset. Valid presets: ${TOOL_PRESETS.join(", ")}.`
  );
}
export const MCP_TOOL_PRESET: ToolPreset = parsedToolPreset;
