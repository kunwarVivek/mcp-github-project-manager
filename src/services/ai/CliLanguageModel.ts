/**
 * CLI Language Model
 *
 * Adapts a locally installed, already-authenticated coding CLI (`claude -p`,
 * `codex exec`) into a Vercel AI SDK LanguageModelV4, so `ai_*` actions can run
 * on the operator's own subscription without an API key. Selected only by an
 * explicit `AI_<ROLE>_PROVIDER=claude-cli|codex-cli`; never auto-detected.
 *
 * The CLI owns authentication. This module never reads, stores or logs a
 * subscription token: `CLAUDE_CODE_OAUTH_TOKEN` is only forwarded to the child
 * environment, and prompt text only ever travels on the child's stdin.
 */

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
  LanguageModelV4Usage,
} from "@ai-sdk/provider";
import { z } from "zod";
import { getOptionalConfigValue } from "../../env";
import { redactSecretPatterns } from "../../infrastructure/logger/redaction";
import { AIServiceError, type AIServiceErrorCode } from "./context/response-meta";

export const CLI_PROVIDERS = ["claude-cli", "codex-cli"] as const;
export type CliProviderId = (typeof CLI_PROVIDERS)[number];

export const isCliProvider = (value: string): value is CliProviderId =>
  (CLI_PROVIDERS as readonly string[]).includes(value);

export type CliFailureKind = "not-installed" | "not-logged-in" | "quota" | "timeout" | "failed";

/**
 * A typed CLI failure carrying the fix hint. `retryable: false` tells the
 * resilience retry policy not to repeat a call that cannot succeed (missing
 * binary, no login, exhausted quota, timeout).
 */
export class CliProviderError extends AIServiceError {
  readonly kind: CliFailureKind;
  readonly retryable: boolean;

  constructor(kind: CliFailureKind, message: string, cause?: unknown) {
    const code: AIServiceErrorCode =
      kind === "not-installed" || kind === "not-logged-in" ? "AI_UNAVAILABLE" : "AI_CALL_FAILED";
    super(code, message, { cause });
    this.name = "CliProviderError";
    this.kind = kind;
    this.retryable = kind === "failed";
  }
}

/** Token usage as the CLI reported it. */
export interface CliUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/** What a backend extracts from one CLI run. */
export interface CliParsed {
  text: string;
  usage: CliUsage;
  costUsd?: number;
  /** The model hit its output limit. */
  truncated?: boolean;
}

/** Normalised request handed to a backend. */
export interface CliRequest {
  model: string;
  system: string | undefined;
  /** The conversation, flattened to one prompt (the CLIs take a single user turn). */
  prompt: string;
  /** JSON Schema for the final answer, when the caller asked for an object. */
  schema: Record<string, unknown> | undefined;
  /** Scratch directory owned by this call (cwd of the child; schema files go here). */
  workDir: string;
}

export interface CliInvocation {
  args: string[];
  stdin: string;
}

export interface CliBackend {
  readonly id: CliProviderId;
  /** Human name used in messages, e.g. `Claude Code CLI`. */
  readonly label: string;
  readonly defaultBinary: string;
  /** Env var overriding the binary path. */
  readonly binaryEnv: string;
  /** Shell command that signs the CLI in. */
  readonly loginCommand: string;
  /** Extra clause for the not-logged-in hint. */
  readonly loginHintExtra?: string;
  /** Install pointer for the not-installed hint. */
  readonly installHint: string;
  buildInvocation(request: CliRequest): Promise<CliInvocation>;
  /** Parse a finished run; throws {@link CliProviderError} on a CLI-reported failure. */
  parseOutput(stdout: string, stderr: string, exitCode: number | null): CliParsed;
  /** Environment for the child process (token pass-through). */
  childEnv(): NodeJS.ProcessEnv;
}

// --------------------------------------------------------------------------
// Configuration (read at call time, never cached)
// --------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_CONCURRENCY = 2;
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

function positiveInt(name: string, fallback: number): number {
  const parsed = Number.parseInt(getOptionalConfigValue(name, ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Wall-clock limit for one CLI process (`AI_CLI_TIMEOUT_MS`, default 180000). */
export const cliTimeoutMs = (): number => positiveInt("AI_CLI_TIMEOUT_MS", DEFAULT_TIMEOUT_MS);

/** Binary to run for a backend (`CLAUDE_CLI_PATH` / `CODEX_CLI_PATH`). */
export const cliBinary = (backend: Pick<CliBackend, "binaryEnv" | "defaultBinary">): string =>
  getOptionalConfigValue(backend.binaryEnv, backend.defaultBinary);

// --------------------------------------------------------------------------
// Process runner with a global concurrency cap
// --------------------------------------------------------------------------

class Semaphore {
  private readonly waiters: Array<() => void> = [];
  private active = 0;

  async acquire(limit: number, signal?: AbortSignal): Promise<() => void> {
    while (this.active >= limit) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const at = this.waiters.indexOf(wake);
          if (at >= 0) this.waiters.splice(at, 1);
          reject(signal?.reason ?? new Error("aborted"));
        };
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        if (signal?.aborted) return onAbort();
        signal?.addEventListener("abort", onAbort, { once: true });
        this.waiters.push(wake);
      });
    }
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.waiters.shift()?.();
    };
  }
}

const processSlots = new Semaphore();

export interface CliRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

interface RunOptions {
  binary: string;
  args: string[];
  stdin?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
}

/** Spawn the CLI, feed stdin, collect capped output. Rejects with `ENOENT` / timeout / abort. */
export function runCliProcess(options: RunOptions): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(options.binary, options.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const kill = () => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);
    const onAbort = () => {
      kill();
      finish(() => reject(options.signal?.reason ?? new Error("aborted")));
    };
    if (options.signal?.aborted) return onAbort();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (stdout.length < MAX_STDOUT_BYTES) stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < MAX_STDERR_BYTES) stderr += chunk;
    });
    child.on("error", (error) => finish(() => reject(error)));
    child.on("close", (exitCode) =>
      finish(() =>
        timedOut
          ? reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }))
          : resolve({ stdout, stderr, exitCode })
      )
    );
    child.stdin.on("error", () => undefined); // a CLI that exits early closes the pipe
    child.stdin.end(options.stdin ?? "");
  });
}

// --------------------------------------------------------------------------
// Failure classification (shared by both backends)
// --------------------------------------------------------------------------

const AUTH_PATTERN =
  /not logged in|please (?:run )?\/?login|invalid bearer|invalid api key|authenticat|unauthori[sz]ed|\b401\b|missing bearer|oauth token|token (?:has )?expired|log in again|codex login/i;
const QUOTA_PATTERN =
  /usage limit|limit reached|quota|rate.?limit|\b429\b|out of credits|credit balance|overloaded|too many requests|resets? (?:at|in)/i;

function firstLine(text: string): string {
  return redactSecretPatterns(text.trim().split("\n")[0] ?? "").slice(0, 240);
}

/** Map a CLI-reported failure message to a typed error with a fix hint. */
export function classifyCliFailure(backend: CliBackend, rawMessage: string): CliProviderError {
  const detail = firstLine(rawMessage);
  const suffix = detail ? ` CLI said: ${detail}` : "";
  if (AUTH_PATTERN.test(rawMessage)) {
    return new CliProviderError(
      "not-logged-in",
      `${backend.label} is not logged in or its credentials were rejected. Fix: run \`${backend.loginCommand}\`${backend.loginHintExtra ?? ""}.${suffix}`
    );
  }
  if (QUOTA_PATTERN.test(rawMessage)) {
    return new CliProviderError(
      "quota",
      `${backend.label} refused the call: subscription quota or rate limit reached. Fix: wait for the limit to reset, or switch this role to another provider.${suffix}`
    );
  }
  return new CliProviderError("failed", `${backend.label} failed.${suffix}`);
}

// --------------------------------------------------------------------------
// JSON helpers
// --------------------------------------------------------------------------

/** Strip a markdown code fence wrapped around a JSON answer. */
export function stripJsonFence(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?\s*```$/);
  return fenced ? fenced[1].trim() : trimmed;
}

type JsonCheck = { ok: true; text: string } | { ok: false; reason: string };

function checkJson(text: string, validator: z.ZodType | undefined): JsonCheck {
  const candidate = stripJsonFence(text);
  let value: unknown;
  try {
    value = JSON.parse(candidate);
  } catch (error) {
    return { ok: false, reason: `not valid JSON (${(error as Error).message})` };
  }
  if (validator) {
    const verdict = validator.safeParse(value);
    if (!verdict.success) {
      const issue = verdict.error.issues[0];
      return {
        ok: false,
        reason: `does not match the schema (${issue?.path.join(".") || "root"}: ${issue?.message})`,
      };
    }
  }
  return { ok: true, text: candidate };
}

function schemaValidator(schema: Record<string, unknown> | undefined): z.ZodType | undefined {
  if (!schema) return undefined;
  try {
    return z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  } catch {
    return undefined; // a schema zod cannot translate: the AI SDK validates the parsed object itself
  }
}

const JSON_INSTRUCTION =
  "Respond with a single valid JSON value only. No markdown fences, no explanation, no text before or after it.";

// --------------------------------------------------------------------------
// Prompt flattening
// --------------------------------------------------------------------------

function textOf(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content
    .map((part) => (part.type === "text" ? (part.text ?? "") : "[non-text]"))
    .join("\n");
}

/** Split an AI SDK prompt into a system string and one flattened conversation. */
export function flattenPrompt(prompt: LanguageModelV4Prompt): {
  system: string | undefined;
  conversation: string;
} {
  const system: string[] = [];
  const turns: Array<{ role: "user" | "assistant"; text: string }> = [];
  for (const message of prompt) {
    if (message.role === "system") system.push(message.content);
    else if (message.role === "user") turns.push({ role: "user", text: textOf(message.content) });
    else if (message.role === "assistant") {
      const text = textOf(message.content.filter((part) => part.type === "text"));
      if (text) turns.push({ role: "assistant", text });
    }
  }
  const conversation =
    turns.length === 1 && turns[0].role === "user"
      ? turns[0].text
      : turns
          .map((turn) => `${turn.role === "user" ? "User" : "Assistant"}:\n${turn.text}`)
          .join("\n\n");
  return { system: system.length ? system.join("\n\n") : undefined, conversation };
}

// --------------------------------------------------------------------------
// The model
// --------------------------------------------------------------------------

export class CliLanguageModel implements LanguageModelV4 {
  readonly specificationVersion = "v4" as const;
  readonly provider: string;
  readonly modelId: string;
  readonly defaultObjectGenerationMode = "json" as const;
  readonly supportedUrls: Record<string, RegExp[]> = {};

  constructor(
    private readonly backend: CliBackend,
    private readonly model: string
  ) {
    this.provider = backend.id;
    this.modelId = model || "cli-default";
  }

  async doGenerate(options: LanguageModelV4CallOptions): Promise<LanguageModelV4GenerateResult> {
    const { system, conversation } = flattenPrompt(options.prompt ?? []);
    const wantsJson = options.responseFormat?.type === "json";
    const schema = wantsJson
      ? options.responseFormat?.type === "json"
        ? (options.responseFormat.schema as Record<string, unknown> | undefined)
        : undefined
      : undefined;
    const effectiveSystem = wantsJson
      ? [system, JSON_INSTRUCTION].filter(Boolean).join("\n\n")
      : system;

    let parsed = await this.runOnce(
      { system: effectiveSystem, prompt: conversation || "Hello", schema },
      options.abortSignal
    );
    let text = parsed.text;

    if (wantsJson) {
      const validator = schemaValidator(schema);
      const first = checkJson(text, validator);
      if (first.ok) {
        text = first.text;
      } else {
        // One repair retry: show the model its own answer and what was wrong.
        const retry = await this.runOnce(
          {
            system: effectiveSystem,
            prompt: `${conversation}\n\nYour previous answer was ${first.reason}:\n${text}\n\nReply again with the corrected JSON only.`,
            schema,
          },
          options.abortSignal
        );
        parsed = mergeParsed(parsed, retry);
        const second = checkJson(retry.text, validator);
        text = second.ok ? second.text : retry.text; // the AI SDK raises the typed no-object error
      }
    }

    return {
      content: [{ type: "text" as const, text }],
      finishReason: {
        unified: parsed.truncated ? ("length" as const) : ("stop" as const),
        raw: undefined,
      },
      usage: toV4Usage(parsed.usage),
      providerMetadata:
        parsed.costUsd === undefined ? undefined : { [this.provider]: { costUsd: parsed.costUsd } },
      warnings: [],
    };
  }

  async doStream(options: LanguageModelV4CallOptions): Promise<LanguageModelV4StreamResult> {
    // The CLIs are run one-shot; emit the full answer as one chunk.
    const result = await this.doGenerate(options);
    const textContent = result.content.find((c) => c.type === "text");
    const text = textContent && "text" in textContent ? textContent.text : "";
    const stream = new ReadableStream<LanguageModelV4StreamPart>({
      start(controller) {
        const id = `cli-${Date.now()}`;
        controller.enqueue({ type: "stream-start", warnings: [] });
        controller.enqueue({ type: "text-start", id });
        controller.enqueue({ type: "text-delta", id, delta: text });
        controller.enqueue({ type: "text-end", id });
        controller.enqueue({
          type: "finish",
          usage: result.usage,
          finishReason: result.finishReason,
          ...(result.providerMetadata && { providerMetadata: result.providerMetadata }),
        });
        controller.close();
      },
    });
    return { stream };
  }

  private async runOnce(
    input: {
      system: string | undefined;
      prompt: string;
      schema: Record<string, unknown> | undefined;
    },
    signal: AbortSignal | undefined
  ): Promise<CliParsed> {
    const workDir = await mkdtemp(join(tmpdir(), `mcp-gpm-${this.backend.id}-`));
    const release = await processSlots.acquire(
      positiveInt("AI_CLI_MAX_CONCURRENCY", DEFAULT_CONCURRENCY),
      signal
    );
    try {
      const invocation = await this.backend.buildInvocation({
        model: this.model,
        system: input.system,
        prompt: input.prompt,
        schema: input.schema,
        workDir,
      });
      const binary = cliBinary(this.backend);
      let run: CliRunResult;
      try {
        run = await runCliProcess({
          binary,
          args: invocation.args,
          stdin: invocation.stdin,
          cwd: workDir,
          env: this.backend.childEnv(),
          timeoutMs: cliTimeoutMs(),
          signal,
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EACCES") {
          throw new CliProviderError(
            "not-installed",
            `${this.backend.label} not found or not executable ("${binary}"). Fix: ${this.backend.installHint}, or set ${this.backend.binaryEnv} to its full path.`,
            error
          );
        }
        if (code === "ETIMEDOUT") {
          throw new CliProviderError(
            "timeout",
            `${this.backend.label} did not answer within ${cliTimeoutMs()} ms. Fix: raise AI_CLI_TIMEOUT_MS or shorten the request.`,
            error
          );
        }
        throw error;
      }
      return this.backend.parseOutput(run.stdout, run.stderr, run.exitCode);
    } finally {
      release();
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function mergeParsed(a: CliParsed, b: CliParsed): CliParsed {
  const sum = (x?: number, y?: number) =>
    x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0);
  return {
    text: b.text,
    truncated: b.truncated,
    costUsd: sum(a.costUsd, b.costUsd),
    usage: {
      inputTokens: a.usage.inputTokens + b.usage.inputTokens,
      outputTokens: a.usage.outputTokens + b.usage.outputTokens,
      cacheReadTokens: sum(a.usage.cacheReadTokens, b.usage.cacheReadTokens),
      cacheWriteTokens: sum(a.usage.cacheWriteTokens, b.usage.cacheWriteTokens),
    },
  };
}

/** `inputTokens.total` counts cache reads and writes too: it is what the call consumed. */
function toV4Usage(usage: CliUsage): LanguageModelV4Usage {
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  return {
    inputTokens: {
      total: usage.inputTokens + cacheRead + cacheWrite,
      noCache: usage.inputTokens,
      cacheRead: usage.cacheReadTokens,
      cacheWrite: usage.cacheWriteTokens,
    },
    outputTokens: { total: usage.outputTokens, text: undefined, reasoning: undefined },
  };
}
