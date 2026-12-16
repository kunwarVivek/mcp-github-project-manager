/**
 * Shared helper for the basic examples: spawn this repository's stdio server
 * (`node build/index.js`, with the caller's environment) and call its public
 * compound tools — the same surface any MCP harness sees.
 *
 *   pnpm run build   # once; the examples run the built server
 */

import process from "node:process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

export type Json = Record<string, unknown>;

export interface McpSession {
  /** Call `tool` with `args` (include `action`); throws on a tool error or `ok: false`. */
  call(tool: string, args: Json): Promise<Json>;
  close(): Promise<void>;
}

/** Fail fast when the repository is not configured. */
export function requireEnv(...names: string[]): void {
  for (const name of names) {
    if (!process.env[name]) {
      process.stderr.write(`Error: ${name} environment variable is required\n`);
      process.exit(1);
    }
  }
}

/** Unwrap the structured payload of a tool response (JSON text blob as fallback). */
function payload(response: unknown): unknown {
  const r = response as { structuredContent?: Json; content?: Array<{ text?: string }> };
  if (r.structuredContent) {
    const inner = r.structuredContent;
    return inner.structuredContent !== undefined ? payload(inner) : inner;
  }
  const text = r.content?.[0]?.text;
  if (!text) return response;
  try {
    return payload(JSON.parse(text));
  } catch {
    return text;
  }
}

export async function openSession(name: string): Promise<McpSession> {
  const serverEntry = fileURLToPath(new URL("../../build/index.js", import.meta.url));
  const env = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  );
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [serverEntry], env })
  );

  return {
    async call(tool, args) {
      const label = `${tool}/${String(args.action)}`;
      const response = await client.callTool({ name: tool, arguments: args });
      const body = payload(response);
      if (response.isError || !body || typeof body !== "object") {
        throw new Error(`${label} failed: ${JSON.stringify(body)}`);
      }
      if ((body as Json).ok === false) {
        throw new Error(`${label} refused: ${JSON.stringify(body)}`);
      }
      return body as Json;
    },
    close: () => client.close(),
  };
}

/** Run an example's `main`, closing the session and mapping a failure to exit code 1. */
export async function runExample(
  name: string,
  main: (session: McpSession) => Promise<void>
): Promise<void> {
  const session = await openSession(name);
  try {
    await main(session);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    process.exitCode = 1;
  } finally {
    await session.close();
  }
}
