import {
  type CallToolResult,
  fromJsonSchema,
  type JsonSchemaType,
  type McpServer,
} from "@modelcontextprotocol/server";
import type { McpToolListing } from "../tools/compound/compound-tool-definitions";
import type { SpecTool } from "../tools/compound/shared/spec";
import { type TraceParent, traceparentFromMeta } from "./traceparent";
import { guardUnknownTools } from "./unknown-tool";

/** A public tool exactly as the registry advertises it to MCP clients. */
export type PublicTool = McpToolListing;

/** Runs one call; `trace` carries the caller's W3C trace context when it sent one. */
export type ToolCallDispatch = (
  toolName: string,
  args: unknown,
  trace?: { traceparent?: TraceParent }
) => Promise<CallToolResult>;

/**
 * The same JSON value with every object's keys in sorted order. Array order is
 * meaningful (`enum`, `required`, `anyOf`) and is kept.
 */
export function canonicalJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map(canonicalJson) as T;
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(source)
        .sort()
        .map((key) => [key, canonicalJson(source[key])])
    ) as T;
  }
  return value;
}

/**
 * Public tools sorted by name. `tools/list` answers in registration order, so
 * a stable order here is what lets a client cache the list and diff it across
 * restarts.
 */
export function sortedPublicTools(tools: readonly PublicTool[]): PublicTool[] {
  return [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Registers every public tool on `server` in a stable order with canonical
 * schemas, behind the unknown-tool guard.
 *
 * The guard wraps `setRequestHandler` and MUST be installed before the first
 * `registerTool`, which is when the SDK installs `tools/call`; the server must
 * therefore have been constructed without `capabilities.tools`.
 * `specTools` are the tools built from action specs; the guard validates their
 * calls with the zod schema and answers with a per-parameter explanation.
 */
export function registerPublicTools(
  server: McpServer,
  tools: readonly PublicTool[],
  dispatch: ToolCallDispatch,
  specTools: readonly SpecTool[] = []
): void {
  const ordered = sortedPublicTools(tools);
  guardUnknownTools(server.server, ordered, specTools);
  for (const tool of ordered) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        // The schema the client is told about and the one the SDK validates
        // arguments against are the same document, so per-action required
        // arguments are enforced at the protocol boundary.
        inputSchema: fromJsonSchema(canonicalJson(tool.inputSchema) as JsonSchemaType),
        ...(tool.outputSchema
          ? { outputSchema: fromJsonSchema(canonicalJson(tool.outputSchema) as JsonSchemaType) }
          : {}),
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
      },
      async (args: unknown, ctx): Promise<CallToolResult> => {
        const traceparent = traceparentFromMeta(ctx.mcpReq._meta);
        return dispatch(tool.name, args, traceparent ? { traceparent } : undefined);
      }
    );
  }
}
