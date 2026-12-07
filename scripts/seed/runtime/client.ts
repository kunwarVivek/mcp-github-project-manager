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

  constructor(params: {
    tool: string;
    action: string;
    code: string;
    message: string;
    details?: unknown;
  }) {
    super(`${params.tool}/${params.action} failed [${params.code}]: ${params.message}`);
    this.name = "SeedToolError";
    this.tool = params.tool;
    this.action = params.action;
    this.code = params.code;
    this.details = params.details;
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
}

export type CallResult = CallRecord & { data: unknown };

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
} {
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  const message =
    isRecord(first) && typeof first.text === "string" ? first.text : "tool returned an error";
  const meta = isRecord(result._meta) ? result._meta : undefined;
  const err = meta && isRecord(meta.error) ? meta.error : undefined;
  const rawCode = err?.code;
  return {
    code: rawCode === undefined ? "unknown" : String(rawCode),
    message,
    details: err?.data,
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
    return new SeedClient({ client, callsLogPath: options.callsLogPath }, "-");
  }

  scoped(domain: string): SeedClient {
    return new SeedClient(this.core, domain);
  }

  /**
   * Call a compound tool. Returns the parsed payload plus the CallRecord
   * fields; throws SeedToolError when the result is flagged `isError`.
   */
  async call(tool: string, args: Record<string, unknown>): Promise<CallResult> {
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

    const bytes = Buffer.byteLength(JSON.stringify(result), "utf8");
    const record: CallRecord = {
      ts: new Date(started).toISOString(),
      domain: this.domain,
      tool,
      action,
      ms: Date.now() - started,
      bytes,
      isError: result.isError === true,
    };

    if (result.isError === true) {
      const envelope = errorEnvelope(result);
      record.errorCode = envelope.code;
      this.append(record);
      throw new SeedToolError({ tool, action, ...envelope });
    }

    this.append(record);
    return { ...record, data: extractData(result) };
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
