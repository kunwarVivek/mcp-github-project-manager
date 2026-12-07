import { appendFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { type CallToolResult, Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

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

export interface SeedClientOptions {
  /** Command line of the server, e.g. `node build/bin.js` (split on whitespace). */
  serverCmd?: string;
  /** Env layered over the process env for the spawned server. */
  env?: Record<string, string>;
  /** calls.jsonl path; every call appends one CallRecord. */
  callsLogPath?: string;
}

interface Core {
  client: Client;
  callsLogPath?: string;
  options: SeedClientOptions;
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

function errorEnvelope(result: { _meta?: unknown; content?: unknown }): {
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

  static async start(options: SeedClientOptions = {}): Promise<SeedClient> {
    const { command, args } = options.serverCmd
      ? splitCommand(options.serverCmd)
      : { command: process.execPath, args: [join(process.cwd(), "build/bin.js")] };

    const baseEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) baseEnv[key] = value;
    }
    const env: Record<string, string> = {
      ...baseEnv,
      // No webhook listener: a fixed WEBHOOK_PORT would collide across runs.
      SSE_ENABLED: "false",
      // The 5-minute auto-reclaim sweep would race the staged stale-agent step.
      AGENT_RECLAIM_ENABLED: "false",
      ...options.env,
    };

    const client = new Client({ name: "seed", version: "1.0.0" });
    await client.connect(new StdioClientTransport({ command, args, env }));
    return new SeedClient({ client, callsLogPath: options.callsLogPath, options }, "-");
  }

  scoped(domain: string): SeedClient {
    return new SeedClient(this.core, domain);
  }

  /**
   * A second server process with extra env, same command and call log. For
   * checks that need server configuration the main process was not started
   * with (e.g. `INSIGHT_PROJECT_ID` for the attention resource). The caller closes it.
   */
  async sibling(env: Record<string, string>): Promise<SeedClient> {
    const { options } = this.core;
    const started = await SeedClient.start({ ...options, env: { ...options.env, ...env } });
    return started.scoped(this.domain);
  }

  /** The SDK client of this connection, for the protocol surfaces that are not tools. */
  get mcp(): Client {
    return this.core.client;
  }

  /**
   * Call a compound tool and return what it answered, flagged `isError` or not.
   * Only a transport failure throws (SeedToolError, code `transport`).
   */
  async invoke(tool: string, args: Record<string, unknown>): Promise<RawReply> {
    const action = typeof args.action === "string" ? args.action : "-";
    const started = Date.now();

    let result: CallToolResult;
    try {
      result = await this.core.client.callTool({ name: tool, arguments: args });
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
  async call(tool: string, args: Record<string, unknown>): Promise<CallResult> {
    const reply = await this.invoke(tool, args);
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
