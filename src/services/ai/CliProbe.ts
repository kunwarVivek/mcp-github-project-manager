/**
 * Cheap, model-free status check of the local AI CLIs for `system doctor`:
 * is the binary on PATH, which version, is it logged in. Never sends a prompt.
 */

import { getOptionalConfigValue } from "../../env";
import { cliBackend } from "./CliBackends";
import { CLI_PROVIDERS, type CliProviderId, cliBinary, runCliProcess } from "./CliLanguageModel";

export interface CliProbeResult {
  provider: CliProviderId;
  /** Binary that was tried (PATH name or `CLAUDE_CLI_PATH` / `CODEX_CLI_PATH`). */
  binary: string;
  installed: boolean;
  version?: string;
  /** Undefined when the CLI exposes no way to tell. */
  loggedIn?: boolean;
  /** Shell command that signs the CLI in. */
  loginCommand: string;
}

const PROBE_TIMEOUT_MS = 10_000;
const ROLES = ["MAIN", "RESEARCH", "FALLBACK", "PRD"] as const;

/** Roles whose `AI_<ROLE>_PROVIDER` selects this CLI provider. */
export function rolesSelecting(provider: CliProviderId): string[] {
  return ROLES.filter(
    (role) => getOptionalConfigValue(`AI_${role}_PROVIDER`, "").trim().toLowerCase() === provider
  ).map((role) => role.toLowerCase());
}

async function run(binary: string, args: string[], env: NodeJS.ProcessEnv) {
  return runCliProcess({ binary, args, env, timeoutMs: PROBE_TIMEOUT_MS });
}

async function loggedInStatus(
  provider: CliProviderId,
  binary: string,
  env: NodeJS.ProcessEnv
): Promise<boolean | undefined> {
  try {
    if (provider === "claude-cli") {
      // A long-lived token in the environment authenticates without a stored login.
      if (getOptionalConfigValue("CLAUDE_CODE_OAUTH_TOKEN", "")) return true;
      const { stdout, exitCode } = await run(binary, ["auth", "status"], env);
      if (exitCode !== 0 && !stdout.trim()) return false;
      try {
        return (JSON.parse(stdout) as { loggedIn?: unknown }).loggedIn === true;
      } catch {
        return exitCode === 0 && !/not logged in/i.test(stdout);
      }
    }
    const { stdout, stderr, exitCode } = await run(binary, ["login", "status"], env);
    return (
      exitCode === 0 &&
      /logged in/i.test(stdout + stderr) &&
      !/not logged in/i.test(stdout + stderr)
    );
  } catch {
    return undefined;
  }
}

/** Probe one CLI. Never throws. */
export async function probeCli(provider: CliProviderId): Promise<CliProbeResult> {
  const backend = cliBackend(provider);
  const binary = cliBinary(backend);
  const base = { provider, binary, loginCommand: backend.loginCommand };
  const env = backend.childEnv();
  let version: string;
  try {
    const { stdout, exitCode } = await run(binary, ["--version"], env);
    if (exitCode !== 0) return { ...base, installed: false };
    version = stdout.trim().split("\n")[0] ?? "";
  } catch {
    return { ...base, installed: false };
  }
  return {
    ...base,
    installed: true,
    version,
    loggedIn: await loggedInStatus(provider, binary, env),
  };
}

/** Probe every supported CLI concurrently. */
export function probeAllClis(): Promise<CliProbeResult[]> {
  return Promise.all(CLI_PROVIDERS.map(probeCli));
}
