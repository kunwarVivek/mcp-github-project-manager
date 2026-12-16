/**
 * Backends for the CLI language model: how to invoke `claude -p` and
 * `codex exec` for a one-shot, tool-less generation and how to read what they
 * print. Output shapes were captured from Claude Code 2.1.337
 * (`--output-format json`) and Codex 0.174.0 (`exec --json`).
 */

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getOptionalConfigValue } from "../../env";
import {
  type CliBackend,
  type CliInvocation,
  type CliParsed,
  type CliProviderId,
  type CliRequest,
  classifyCliFailure,
} from "./CliLanguageModel";

const DEFAULT_SYSTEM = "You are a precise assistant. Answer the request directly.";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Process basics every CLI needs to start, resolve its config dir and reach the network. */
const BASE_ENV_NAMES = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TERM",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  // Windows equivalents of HOME / PATH resolution.
  "SYSTEMROOT",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PATHEXT",
  "COMSPEC",
] as const;

/**
 * The environment a CLI child gets: process basics plus the CLI's own credentials,
 * nothing else. Issue and PRD text is untrusted prompt input and the child (codex
 * has a shell tool) can read its environment, so GITHUB_TOKEN, other providers' keys
 * and SECRETS_DIR must never reach it. `credentials` are resolved through
 * `getOptionalConfigValue`, so a value kept in SECRETS_DIR is passed without the
 * directory itself being exposed. `LC_*` and `credentialPrefixes` match by prefix.
 */
function scrubbedEnv(
  credentials: readonly string[],
  credentialPrefixes: readonly string[] = []
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      (BASE_ENV_NAMES as readonly string[]).includes(name) ||
      name.startsWith("LC_") ||
      credentialPrefixes.some((prefix) => name.startsWith(prefix))
    ) {
      env[name] = value;
    }
  }
  for (const name of credentials) {
    const value = getOptionalConfigValue(name, "");
    if (value) env[name] = value;
  }
  return env;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

// --------------------------------------------------------------------------
// Claude Code
// --------------------------------------------------------------------------

export const claudeBackend: CliBackend = {
  id: "claude-cli",
  label: "Claude Code CLI",
  defaultBinary: "claude",
  binaryEnv: "CLAUDE_CLI_PATH",
  loginCommand: "claude /login",
  loginHintExtra:
    " (or run `claude setup-token` once and pass the token as CLAUDE_CODE_OAUTH_TOKEN, e.g. in a container)",
  installHint:
    "install Claude Code (https://docs.claude.com/en/docs/claude-code) so `claude` is on PATH",

  async buildInvocation(request: CliRequest): Promise<CliInvocation> {
    const args = [
      "-p",
      "--output-format",
      "json",
      "--no-session-persistence",
      // Generate only: no tools, no MCP servers, no session on disk.
      "--tools",
      "",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      // A schema answer is delivered through a structured-output turn.
      "--max-turns",
      request.schema ? "4" : "1",
      "--system-prompt",
      request.system ?? DEFAULT_SYSTEM,
    ];
    if (request.model) args.push("--model", request.model);
    if (request.schema) args.push("--json-schema", JSON.stringify(request.schema));
    return { args, stdin: request.prompt };
  },

  parseOutput(stdout, stderr, exitCode): CliParsed {
    let json: Record<string, unknown> | undefined;
    try {
      json = asRecord(JSON.parse(stdout));
    } catch {
      json = undefined;
    }
    if (json?.type !== "result") {
      throw classifyCliFailure(claudeBackend, stderr || stdout || `exit code ${exitCode}`);
    }
    const result = typeof json.result === "string" ? json.result : "";
    if (json.is_error === true || (json.subtype !== undefined && json.subtype !== "success")) {
      const status =
        typeof json.api_error_status === "number" ? `API ${json.api_error_status}: ` : "";
      throw classifyCliFailure(
        claudeBackend,
        `${status}${result || String(json.subtype ?? json.terminal_reason ?? "unknown error")}`
      );
    }
    const usage = asRecord(json.usage) ?? {};
    return {
      text: json.structured_output !== undefined ? JSON.stringify(json.structured_output) : result,
      usage: {
        inputTokens: num(usage.input_tokens),
        outputTokens: num(usage.output_tokens),
        cacheReadTokens: num(usage.cache_read_input_tokens),
        cacheWriteTokens: num(usage.cache_creation_input_tokens),
      },
      costUsd: typeof json.total_cost_usd === "number" ? json.total_cost_usd : undefined,
      truncated: json.stop_reason === "max_tokens",
    };
  },

  childEnv(): NodeJS.ProcessEnv {
    // The long-lived subscription token (also from SECRETS_DIR) or Claude's own API
    // key; handed to the child only: never logged, never stored.
    return scrubbedEnv(
      ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
      ["CLAUDE_", "ANTHROPIC_BASE_URL"]
    );
  },
};

// --------------------------------------------------------------------------
// Codex
// --------------------------------------------------------------------------

/**
 * `codex exec --output-schema` is passed to OpenAI structured outputs, which
 * accepts only strict schemas: every object closed (`additionalProperties:
 * false`) with all properties required. Anything else goes through the prompt.
 */
export function isStrictSchema(schema: unknown): boolean {
  const node = asRecord(schema);
  if (!node) return true;
  if (node.type === "object" || node.properties !== undefined) {
    const properties = asRecord(node.properties) ?? {};
    const required = Array.isArray(node.required) ? node.required : [];
    if (node.additionalProperties !== false) return false;
    if (!Object.keys(properties).every((key) => required.includes(key))) return false;
    if (!Object.values(properties).every(isStrictSchema)) return false;
  }
  if (node.items !== undefined && !isStrictSchema(node.items)) return false;
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const branches = node[key];
    if (Array.isArray(branches) && !branches.every(isStrictSchema)) return false;
  }
  return true;
}

export const codexBackend: CliBackend = {
  id: "codex-cli",
  label: "Codex CLI",
  defaultBinary: "codex",
  binaryEnv: "CODEX_CLI_PATH",
  loginCommand: "codex login",
  installHint: "install Codex (`npm i -g @openai/codex`) so `codex` is on PATH",

  async buildInvocation(request: CliRequest): Promise<CliInvocation> {
    const args = [
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--sandbox",
      "read-only",
      "--ephemeral",
      // Ignore the operator's config.toml (MCP servers, hooks) and exec-policy rules.
      "--ignore-user-config",
      "--ignore-rules",
      "--color",
      "never",
      "-C",
      request.workDir,
    ];
    if (request.model) args.push("-m", request.model);

    let prompt = request.prompt;
    if (request.system) prompt = `${request.system}\n\n---\n\n${prompt}`;
    if (request.schema) {
      if (isStrictSchema(request.schema)) {
        const schemaPath = join(request.workDir, "output-schema.json");
        await writeFile(schemaPath, JSON.stringify(request.schema));
        args.push("--output-schema", schemaPath);
      } else {
        prompt = `${prompt}\n\nThe answer must be JSON matching this JSON Schema:\n${JSON.stringify(request.schema)}`;
      }
    }
    args.push("-"); // prompt on stdin
    return { args, stdin: prompt };
  },

  parseOutput(stdout, stderr, exitCode): CliParsed {
    let message: string | undefined;
    let failure: string | undefined;
    let usage: Record<string, unknown> | undefined;
    for (const line of stdout.split("\n")) {
      const event = parseJsonLine(line);
      if (!event) continue;
      const item = asRecord(event.item);
      if (event.type === "item.completed" && item?.type === "agent_message") {
        if (typeof item.text === "string") message = item.text;
      } else if (event.type === "turn.completed") {
        usage = asRecord(event.usage);
      } else if (event.type === "turn.failed") {
        failure = String(asRecord(event.error)?.message ?? "turn failed");
      } else if (event.type === "error" && typeof event.message === "string") {
        failure = event.message;
      }
    }
    if (failure !== undefined || message === undefined) {
      throw classifyCliFailure(codexBackend, failure ?? (stderr || `exit code ${exitCode}`));
    }
    const cached = num(usage?.cached_input_tokens);
    return {
      text: message,
      usage: {
        // Codex reports cached tokens inside input_tokens; split them back out.
        inputTokens: Math.max(0, num(usage?.input_tokens) - cached),
        outputTokens: num(usage?.output_tokens),
        cacheReadTokens: cached,
      },
    };
  },

  childEnv(): NodeJS.ProcessEnv {
    return scrubbedEnv(["OPENAI_API_KEY"], ["CODEX_", "OPENAI_BASE_URL"]);
  },
};

function parseJsonLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
}

const BACKENDS: Record<CliProviderId, CliBackend> = {
  "claude-cli": claudeBackend,
  "codex-cli": codexBackend,
};

export const cliBackend = (id: CliProviderId): CliBackend => BACKENDS[id];
