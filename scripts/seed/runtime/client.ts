import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { freemem, loadavg, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import process from "node:process";
import {
  type CallToolResult,
  Client,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { logTo } from "./context";

const log = logTo("seed");

export type Json = Record<string, unknown>;

/** One line of calls.jsonl. */
export interface CallRecord {
  ts: string;
  domain: string;
  tool: string;
  action: string;
  ms: number;
  bytes: number;
  isError: boolean;
  errorCode?: string;
}

/** A tool result flagged `isError` (ADR-007 envelope) or a transport failure. */
export class SeedToolError extends Error {
  readonly tool: string;
  readonly action: string;
  readonly code: string;
  readonly details: unknown;
  /** The JSON body of the error result when it is one (an `ok:false` ActionOutcome), else undefined. */
  readonly body: unknown;

  constructor(params: {
    tool: string;
    action: string;
    code: string;
    message: string;
    details?: unknown;
    body?: unknown;
  }) {
    super(`${params.tool}/${params.action} failed [${params.code}]: ${params.message}`);
    this.name = "SeedToolError";
    this.tool = params.tool;
    this.action = params.action;
    this.code = params.code;
    this.details = params.details;
    this.body = params.body;
  }
}

/**
 * A spawned server that did not finish the MCP handshake. Nothing was asked of the product, so it
 * says nothing about the behaviour a journey checks. `cause` is the SDK's error.
 */
export class SeedStartError extends Error {
  /** How many times the server was started before giving up. */
  readonly attempts: number;

  constructor(message: string, params: { attempts: number; cause: unknown }) {
    super(message, { cause: params.cause });
    this.name = "SeedStartError";
    this.attempts = params.attempts;
  }
}

/** A running server reached over Streamable HTTP (`POST /mcp`) instead of a spawned stdio child. */
export interface RemoteServer {
  /** The /mcp endpoint, e.g. http://platform:3001/mcp. */
  url: string;
  /** Sent as `Authorization: Bearer`; the server's EVENTS_AUTH_TOKEN or an OAuth access token. */
  token?: string;
}

export type SeedTransport = "stdio" | "http";

export function isSeedTransport(value: string): value is SeedTransport {
  return value === "stdio" || value === "http";
}

/**
 * The transport the seed runs over: `SEED_TRANSPORT` (default stdio). For http the server is
 * `SEED_MCP_URL` (default http://127.0.0.1:3001/mcp) with the bearer `SEED_MCP_TOKEN`, else
 * `EVENTS_AUTH_TOKEN`, else the file `$SECRETS_DIR/EVENTS_AUTH_TOKEN`.
 */
export function remoteFromEnv(transport: SeedTransport): RemoteServer | undefined {
  if (transport !== "http") return undefined;
  let token = process.env.SEED_MCP_TOKEN || process.env.EVENTS_AUTH_TOKEN;
  if (!token && process.env.SECRETS_DIR) {
    try {
      token = readFileSync(join(process.env.SECRETS_DIR, "EVENTS_AUTH_TOKEN"), "utf8").trim();
    } catch {
      // no secret file: the server may be unauthenticated
    }
  }
  return {
    url: process.env.SEED_MCP_URL || "http://127.0.0.1:3001/mcp",
    token: token || undefined,
  };
}

export interface SeedClientOptions {
  /**
   * Talk to a running server over Streamable HTTP. The server's own configuration (owner, repo,
   * token, policy, reclaim) is then the server's, not the seed's `env`; `sibling()` still starts a
   * local stdio server for the checks that need their own configuration.
   */
  remote?: RemoteServer;
  /** Command line of the server, e.g. `node build/bin.js` (split on whitespace). */
  serverCmd?: string;
  /** Env layered over the process env for the spawned server; an `undefined` value removes the variable. */
  env?: Record<string, string | undefined>;
  /** calls.jsonl path; every call appends one CallRecord. */
  callsLogPath?: string;
  /**
   * How long a spawned server has to answer `initialize`, in ms (default `START_TIMEOUT_MS`).
   * Every sibling and restart of the connection inherits it.
   */
  startTimeoutMs?: number;
}

interface Core {
  client: Client;
  transport: StdioClientTransport | StreamableHTTPClientTransport;
  callsLogPath?: string;
  options: SeedClientOptions;
  /** One flag for a connection, its scoped views and the siblings started from it. */
  closing: { on: boolean };
}

/**
 * The scope `replayCleanup` calls under: the one scope a closing client still sends (see
 * `SeedClient.startClosing`).
 */
export const CLEANUP_SCOPE = "cleanup";

/** Per-call options. */
export interface CallOptions {
  /** Request timeout in ms (the SDK default is 60 000); set it above a slow tool's own limit. */
  timeoutMs?: number;
}

/** A successful tool answer: its parsed payload and how long it took. */
export interface CallResult {
  tool: string;
  action: string;
  ms: number;
  data: unknown;
}

/**
 * One tool answer, whether or not it is flagged `isError`. `body` is the parsed
 * payload (for an error result: the JSON text when it is JSON, e.g. an
 * `ok:false` ActionOutcome, else undefined); `message` is the first text block.
 */
export interface RawReply {
  tool: string;
  action: string;
  isError: boolean;
  /** `_meta.error.code` of an error result. */
  code?: string;
  message: string;
  body: unknown;
  ms: number;
}

/** Canonical object guard for the seed package. */
export function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Executors wrap results at two levels (`structuredContent` and, inside it,
 * another `structuredContent`); a JSON text blob is the fallback.
 */
function extractData(result: { structuredContent?: unknown; content?: unknown }): unknown {
  let inner: unknown = result.structuredContent;
  while (isRecord(inner) && inner.structuredContent !== undefined) {
    inner = inner.structuredContent;
  }
  if (inner !== undefined) return inner;

  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  const text = isRecord(first) && typeof first.text === "string" ? first.text : undefined;
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function errorEnvelope(result: {
  _meta?: unknown;
  content?: unknown;
  structuredContent?: unknown;
}): {
  code: string;
  message: string;
  details: unknown;
  body: unknown;
} {
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  const message =
    isRecord(first) && typeof first.text === "string" ? first.text : "tool returned an error";
  const meta = isRecord(result._meta) ? result._meta : undefined;
  const err = meta && isRecord(meta.error) ? meta.error : undefined;
  const rawCode = err?.code;
  let body: unknown;
  try {
    body = JSON.parse(message);
  } catch {
    body = undefined;
  }
  // A refusal whose text is prose (NOT_FOUND, VALIDATION_FAILED) carries its outcome
  // (`state.hint`, `nextActions`) in structuredContent.
  if (!(isRecord(body) && typeof body.ok === "boolean")) {
    let inner: unknown = result.structuredContent;
    while (isRecord(inner) && inner.structuredContent !== undefined)
      inner = inner.structuredContent;
    if (isRecord(inner) && typeof inner.ok === "boolean") body = inner;
  }
  return {
    code: rawCode === undefined ? "unknown" : String(rawCode),
    message,
    details: err?.data,
    body,
  };
}

/** Parses `node build/bin.js` into command + args. */
function splitCommand(cmd: string): { command: string; args: string[] } {
  const parts = cmd.trim().split(/\s+/).filter(Boolean);
  const [command, ...args] = parts;
  if (!command) throw new Error("--server-cmd is empty");
  return { command, args };
}

/** The SDK's own request timeout: a server that is alive but silent this long is not coming. */
const START_TIMEOUT_MS = 60_000;

/** A start that stays silent is repeated once (see `connectStdio`). */
const START_ATTEMPTS = 2;

const MB = 1024 * 1024;

/** The host as a silent start found it: a starved VM shows as a high load and little free memory. */
function hostLoad(): string {
  const load = loadavg()
    .map((value) => value.toFixed(1))
    .join(" ");
  return `host load ${load}, ${Math.round(freemem() / MB)} of ${Math.round(totalmem() / MB)} MB memory free`;
}

interface SpawnSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * Spawn the server and finish the MCP handshake. A process that is alive but sends no reply to
 * `initialize` within `timeoutMs` is abandoned (the SDK closes it) and started once more: a start
 * asks nothing of the product, so repeating it cannot change what a journey proves, and a host
 * that stalled for a minute (a starved Docker VM) is the usual reason. A process that exits or
 * cannot be spawned is a verdict and is not repeated. Either way a failed start is a
 * `SeedStartError` that names the server and, for a silent one, the host; the repeat is logged.
 */
async function connectStdio(
  spec: SpawnSpec,
  timeoutMs: number
): Promise<{ client: Client; transport: StdioClientTransport }> {
  const server = [spec.command, ...spec.args].join(" ");
  for (let attempt = 1; ; attempt++) {
    const client = new Client({ name: "seed", version: "1.0.0" });
    const transport = new StdioClientTransport(spec);
    try {
      await client.connect(transport, { timeout: timeoutMs });
      return { client, transport };
    } catch (error) {
      if (!(error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)) {
        throw new SeedStartError(
          `server start failed (${server}): ${error instanceof Error ? error.message : String(error)}`,
          { attempts: attempt, cause: error }
        );
      }
      const silent = `the server process was alive but sent no reply to initialize within ${timeoutMs} ms (${server}; ${hostLoad()})`;
      if (attempt === START_ATTEMPTS) {
        throw new SeedStartError(`server start failed after ${attempt} attempts: ${silent}`, {
          attempts: attempt,
          cause: error,
        });
      }
      log(`server start stalled: ${silent}; starting it once more`);
    }
  }
}

/**
 * Drives the real MCP server over stdio. `scoped(domain)` returns a view over
 * the same connection that attributes calls to a domain, so parallel domains
 * stay distinguishable in calls.jsonl.
 */
export class SeedClient {
  readonly domain: string;
  private readonly core: Core;

  private constructor(core: Core, domain: string) {
    this.core = core;
    this.domain = domain;
  }

  private static async connect(options: SeedClientOptions): Promise<{
    client: Client;
    transport: StdioClientTransport | StreamableHTTPClientTransport;
  }> {
    if (options.remote) {
      const { url, token } = options.remote;
      const client = new Client({ name: "seed", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(url), {
        requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
      });
      await client.connect(transport);
      return { client, transport };
    }
    const { command, args } = options.serverCmd
      ? splitCommand(options.serverCmd)
      : { command: process.execPath, args: [join(process.cwd(), "build/bin.js")] };

    const merged: Record<string, string | undefined> = {
      ...process.env,
      // No webhook listener: a fixed HTTP_PORT would collide across runs.
      SSE_ENABLED: "false",
      // The 5-minute auto-reclaim sweep would race the staged stale-agent step.
      AGENT_RECLAIM_ENABLED: "false",
      ...options.env,
    };
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(merged)) {
      if (value !== undefined) env[key] = value;
    }

    return connectStdio({ command, args, env }, options.startTimeoutMs ?? START_TIMEOUT_MS);
  }

  static async start(options: SeedClientOptions = {}): Promise<SeedClient> {
    const { client, transport } = await SeedClient.connect(options);
    return new SeedClient(
      { client, transport, callsLogPath: options.callsLogPath, options, closing: { on: false } },
      "-"
    );
  }

  /** How this connection reaches the server. */
  get transport(): SeedTransport {
    return this.core.options.remote ? "http" : "stdio";
  }

  /**
   * SIGKILL the server child: a crash, with no shutdown hooks. Every scoped view
   * of this connection is dead until `restart()`. Over http the server is not ours to kill:
   * only the connection is dropped.
   */
  async kill(): Promise<void> {
    const { transport } = this.core;
    const pid = transport instanceof StdioClientTransport ? transport.pid : null;
    if (pid !== null) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    await this.core.client.close().catch(() => undefined);
  }

  /**
   * Replace the server process behind this connection (kill it first when still
   * alive) with a new one on a fresh, empty CACHE_DIRECTORY, so nothing survives
   * except what the product persisted to GitHub. All scoped views follow. Over http it only
   * reconnects: the remote server keeps its process and cache.
   */
  async restart(env: Record<string, string | undefined> = {}): Promise<void> {
    await this.kill();
    const options: SeedClientOptions = this.core.options.remote
      ? this.core.options
      : {
          ...this.core.options,
          env: {
            ...this.core.options.env,
            CACHE_DIRECTORY: mkdtempSync(join(tmpdir(), "seed-cache-")),
            ...env,
          },
        };
    const { client, transport } = await SeedClient.connect(options);
    this.core.client = client;
    this.core.transport = transport;
    this.core.options = options;
  }

  scoped(domain: string): SeedClient {
    return new SeedClient(this.core, domain);
  }

  /**
   * The run is being cut short (a signal): from now on this client, every scoped view of it and
   * every `sibling()` refuse their calls BEFORE sending them (SeedToolError, code `closing`),
   * except the calls made under `CLEANUP_SCOPE`. A journey lane still running therefore cannot
   * write after cleanup has put back what it changed. A call already sent is not recalled.
   */
  startClosing(): void {
    this.core.closing.on = true;
  }

  /**
   * A second server process with extra env, same command and call log. For
   * checks that need server configuration the main process was not started
   * with (e.g. `PROJECT_ID` for the attention resource). The caller closes it. Always a local
   * stdio server, also when this connection is http.
   */
  async sibling(env: Record<string, string | undefined>): Promise<SeedClient> {
    const { options } = this.core;
    const started = await SeedClient.start({
      ...options,
      remote: undefined,
      env: { ...options.env, ...env },
    });
    started.core.closing = this.core.closing;
    return started.scoped(this.domain);
  }

  /** The SDK client of this connection, for the protocol surfaces that are not tools. */
  get mcp(): Client {
    return this.core.client;
  }

  /**
   * Call a compound tool and return what it answered, flagged `isError` or not.
   * Only a call that did not reach the server throws: a transport failure (SeedToolError, code
   * `transport`) or a client that is closing (code `closing`, see `startClosing`).
   */
  async invoke(
    tool: string,
    args: Record<string, unknown>,
    options: CallOptions = {}
  ): Promise<RawReply> {
    const action = typeof args.action === "string" ? args.action : "-";
    if (this.core.closing.on && this.domain !== CLEANUP_SCOPE) {
      throw new SeedToolError({
        tool,
        action,
        code: "closing",
        message: "the run is closing: only cleanup's calls are sent",
      });
    }
    const started = Date.now();

    let result: CallToolResult;
    try {
      result = await this.core.client.callTool(
        { name: tool, arguments: args },
        {
          ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
          // Supplying `onprogress` makes the SDK send a progressToken; each notification then
          // restarts the timeout, so `timeoutMs` bounds silence, not a long serial bulk write.
          onprogress: () => undefined,
          resetTimeoutOnProgress: true,
        }
      );
    } catch (error) {
      this.append({
        ts: new Date(started).toISOString(),
        domain: this.domain,
        tool,
        action,
        ms: Date.now() - started,
        bytes: 0,
        isError: true,
        errorCode: "transport",
      });
      throw new SeedToolError({
        tool,
        action,
        code: "transport",
        message: error instanceof Error ? error.message : String(error),
      });
    }

    const ms = Date.now() - started;
    const record: CallRecord = {
      ts: new Date(started).toISOString(),
      domain: this.domain,
      tool,
      action,
      ms,
      bytes: Buffer.byteLength(JSON.stringify(result), "utf8"),
      isError: result.isError === true,
    };

    if (result.isError === true) {
      const envelope = errorEnvelope(result);
      record.errorCode = envelope.code;
      this.append(record);
      return {
        tool,
        action,
        isError: true,
        code: envelope.code,
        message: envelope.message,
        body: envelope.body,
        ms,
      };
    }

    this.append(record);
    return { tool, action, isError: false, message: "", body: extractData(result), ms };
  }

  /**
   * Call a compound tool. Returns the parsed payload plus the CallRecord
   * fields; throws SeedToolError when the result is flagged `isError`
   * (a refused `ok:false` outcome is one: use `invoke` to inspect it).
   */
  async call(
    tool: string,
    args: Record<string, unknown>,
    options: CallOptions = {}
  ): Promise<CallResult> {
    const reply = await this.invoke(tool, args, options);
    if (reply.isError) {
      throw new SeedToolError({
        tool,
        action: reply.action,
        code: reply.code ?? "unknown",
        message: reply.message,
        body: reply.body,
      });
    }
    return { tool, action: reply.action, ms: reply.ms, data: reply.body };
  }

  async close(): Promise<void> {
    await this.core.client.close();
  }

  private append(record: CallRecord): void {
    if (this.core.callsLogPath) {
      appendFileSync(this.core.callsLogPath, `${JSON.stringify(record)}\n`);
    }
  }
}
