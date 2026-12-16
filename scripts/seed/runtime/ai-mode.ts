import process from "node:process";
import { FakeLlm } from "../fake-llm/server";

/**
 * `SEED_AI`: which model, if any, the AI journeys run against.
 *
 *   off         no AI provider reaches the server: the model-backed actions must
 *               answer AI_UNAVAILABLE and the AI journeys record `ai-off` skips (default)
 *   fake        an OpenAI-compatible stub (scripts/seed/fake-llm): deterministic,
 *               no key, no quota. SEED_FAKE_LLM_URL points at one that already runs
 *               (a compose service); otherwise the seed starts its own
 *   claude-cli  the host's Claude Code subscription (`AI_*_PROVIDER=claude-cli`)
 *   provider    whatever the environment configures (API keys, per-role endpoints)
 *
 * The mode is a request. Preflight checks the server against it and fails the run
 * when the server cannot do what was asked, so a run never silently covers less.
 */
export type AiMode = "off" | "fake" | "claude-cli" | "provider";

export const AI_MODES: readonly AiMode[] = ["off", "fake", "claude-cli", "provider"];

export function isAiMode(value: unknown): value is AiMode {
  return typeof value === "string" && (AI_MODES as readonly string[]).includes(value);
}

export function parseAiMode(value: string | undefined): AiMode {
  if (value === undefined || value === "") return "off";
  if (!isAiMode(value)) {
    throw new Error(`invalid SEED_AI "${value}" (expected ${AI_MODES.join(" | ")})`);
  }
  return value;
}

/** SEED_AI when set, else the mode a finished run recorded (`journey --run-id`), else off. */
export function resolveAiMode(recorded: unknown): AiMode {
  const requested = process.env.SEED_AI;
  if (requested !== undefined && requested !== "") return parseAiMode(requested);
  return isAiMode(recorded) ? recorded : "off";
}

const ROLES = ["MAIN", "PRD", "RESEARCH", "FALLBACK"] as const;
const FAKE_KEY = "fake-llm-key";

/** Every variable that selects or authorizes a model, cleared so the host's own setup never leaks in. */
const PROVIDER_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "GOOGLE_API_KEY",
  "PERPLEXITY_API_KEY",
  "GOOGLE_VERTEX_PROJECT",
  ...ROLES.flatMap((role) => [
    `AI_${role}_PROVIDER`,
    `AI_${role}_BASE_URL`,
    `AI_${role}_API_KEY`,
    `AI_${role}_MODEL`,
  ]),
  "AI_EMBEDDING_BASE_URL",
  "AI_EMBEDDING_API_KEY",
  "AI_EMBEDDING_MODEL",
] as const;

type Overlay = Record<string, string | undefined>;

function cleared(): Overlay {
  return Object.fromEntries(PROVIDER_ENV.map((name) => [name, undefined]));
}

/** An environment with no model at all, for a server that must answer AI_UNAVAILABLE and say how to fix it. */
export function aiOffEnv(): Overlay {
  return cleared();
}

function fakeOverlay(baseUrl: string): Overlay {
  const overlay = cleared();
  for (const role of ROLES) {
    overlay[`AI_${role}_PROVIDER`] = "openai-compatible";
    overlay[`AI_${role}_BASE_URL`] = baseUrl;
    overlay[`AI_${role}_API_KEY`] = FAKE_KEY;
    overlay[`AI_${role}_MODEL`] = `fake-llm-${role.toLowerCase()}`;
  }
  overlay.AI_EMBEDDING_BASE_URL = baseUrl;
  overlay.AI_EMBEDDING_API_KEY = FAKE_KEY;
  overlay.AI_EMBEDDING_MODEL = "fake-llm-embedding";
  return overlay;
}

function claudeCliOverlay(): Overlay {
  const overlay = cleared();
  const model = process.env.SEED_AI_CLAUDE_MODEL || "haiku";
  for (const role of ROLES) {
    overlay[`AI_${role}_PROVIDER`] = "claude-cli";
    overlay[`AI_${role}_MODEL`] = model;
  }
  // The CLI prefers an API key over the subscription (cleared above): the run spends the subscription.
  overlay.AI_CLI_MAX_CONCURRENCY = "2";
  overlay.AI_CLI_TIMEOUT_MS = "120000";
  // Enhanced task generation asks the model once per generated task for context; each CLI call
  // is minutes of subscription quota, so the plan itself is generated without it.
  overlay.ENHANCED_TASK_GENERATION = "false";
  return overlay;
}

interface Configured {
  mode: AiMode;
  overlay: Overlay;
  /** Origin (no `/v1`) of the stub, in `fake` mode. */
  fakeOrigin?: string;
}

let configured: Configured = { mode: "off", overlay: cleared() };
let started: Promise<Configured> | undefined;
let startedFor: AiMode | undefined;

async function configure(mode: AiMode, remoteServer: boolean): Promise<Configured> {
  switch (mode) {
    case "off":
      return { mode, overlay: cleared() };
    case "provider":
      return { mode, overlay: {} };
    case "claude-cli":
      return { mode, overlay: claudeCliOverlay() };
    case "fake": {
      const external = process.env.SEED_FAKE_LLM_URL;
      if (external) {
        const origin = external.replace(/\/+$/, "").replace(/\/v1$/, "");
        return { mode, overlay: fakeOverlay(`${origin}/v1`), fakeOrigin: origin };
      }
      if (remoteServer) {
        throw new Error(
          "SEED_AI=fake against a running server needs the stub the server already talks to: " +
            "set SEED_FAKE_LLM_URL (and start the server with AI_*_BASE_URL pointing at it)"
        );
      }
      const fake = await FakeLlm.start();
      return { mode, overlay: fakeOverlay(fake.baseUrl), fakeOrigin: fake.origin };
    }
  }
}

/**
 * Prepares the AI side of a run once per process: starts the stub in `fake`
 * mode and fixes the environment overlay every server the seed starts gets.
 * `remoteServer`: the server is already running (Streamable HTTP), so the seed
 * cannot configure it; its own AI setup is only checked by preflight.
 * A second call for another mode is a programming error.
 */
export async function configureAi(
  mode: AiMode,
  options: { remoteServer?: boolean } = {}
): Promise<AiMode> {
  if (started && startedFor !== mode) {
    throw new Error(`AI mode already configured as ${startedFor}, not ${mode}`);
  }
  startedFor = mode;
  started ??= configure(mode, options.remoteServer === true);
  configured = await started;
  return mode;
}

/** Overlay for every server process the seed starts (an `undefined` value removes the variable). */
export function aiServerEnv(): Overlay {
  return configured.overlay;
}

export function aiModeInUse(): AiMode {
  return configured.mode;
}

/** Origin of the stub the server talks to, when the run is in `fake` mode. */
export function fakeLlmOrigin(): string | undefined {
  return configured.fakeOrigin;
}
