import {
  type CallToolResult,
  fromJsonSchema,
  type JsonSchemaType,
  type McpServer,
} from "@modelcontextprotocol/server";
import { getLogger } from "../logger";
import {
  fullOutputSchemaOf,
  type McpToolListing,
} from "../tools/compound/compound-tool-definitions";
import type { SpecTool } from "../tools/compound/shared/spec";
import { withProgress } from "./progress-context";
import { type TraceParent, traceparentFromMeta } from "./traceparent";
import { guardUnknownTools, type PolicyRefusal } from "./unknown-tool";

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

type OutputValidator = ReturnType<typeof fromJsonSchema>;

/**
 * Holds a result to the tool's full output schema before the SDK checks the listed one. The SDK answers a
 * non-error result whose `structuredContent` is missing or does not conform with a JSON-RPC
 * `InvalidParams`, which would put a drifted executor outside the error contract (ADR-007).
 * Here it becomes an `isError` result with code `OutputContractViolation`, the data still in
 * `content` for the caller and the violation logged for the operator.
 */
async function holdToOutputSchema(
  tool: string,
  validator: OutputValidator,
  result: CallToolResult
): Promise<CallToolResult> {
  if (result.isError) return result;
  const checked =
    result.structuredContent === undefined
      ? undefined
      : await validator["~standard"].validate(result.structuredContent);
  if (checked && !checked.issues) return result;
  const issues = checked?.issues
    ? checked.issues.slice(0, 5).map((issue) => issue.message)
    : ["the result carries no structuredContent"];
  getLogger("mcp").error(`${tool} returned a result that violates its outputSchema`, { issues });
  const { structuredContent: _dropped, ...rest } = result;
  return {
    ...rest,
    isError: true,
    _meta: { ...result._meta, error: { code: "OutputContractViolation", issues } },
  };
}

interface ToolSchemas {
  inputSchema: ReturnType<typeof fromJsonSchema>;
  listedOutput: OutputValidator | undefined;
  outputValidator: OutputValidator | undefined;
}

/**
 * Compiled schemas per tool, shared by every server this process builds. Compiling them (Ajv, one
 * validator per schema) costs ~350 ms for the whole surface, and the remote endpoint builds a server
 * per request. The SDK's `fromJsonSchema` result is a pure function of its schema (no per-request
 * state), so it is safe to share; handlers stay per server. Keyed by the serialized schemas, so a
 * tool whose listing differs (another preset, another definition) gets its own entry.
 */
const toolSchemasCache = new Map<string, ToolSchemas>();

function toolSchemasOf(tool: PublicTool): ToolSchemas {
  // The full output schema is memoized per tool name by `fullOutputSchemaOf`; the same object means the same document.
  const fullOutput = fullOutputSchemaOf(tool.name);
  const key = JSON.stringify([tool.name, tool.inputSchema, tool.outputSchema, fullOutput]);
  let schemas = toolSchemasCache.get(key);
  if (schemas === undefined) {
    const listedOutput = tool.outputSchema
      ? fromJsonSchema(canonicalJson(tool.outputSchema) as JsonSchemaType)
      : undefined;
    // The listing carries the envelope only; results are held to the full per-action schema.
    schemas = {
      // The schema the client is told about and the one the SDK validates arguments against are
      // the same document, so per-action required arguments are enforced at the protocol boundary.
      inputSchema: fromJsonSchema(canonicalJson(tool.inputSchema) as JsonSchemaType),
      listedOutput,
      outputValidator: fullOutput
        ? fromJsonSchema(canonicalJson(fullOutput) as JsonSchemaType)
        : listedOutput,
    };
    toolSchemasCache.set(key, schemas);
  }
  return schemas;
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
  specTools: readonly SpecTool[] = [],
  policyRefusal?: PolicyRefusal
): void {
  const ordered = sortedPublicTools(tools);
  guardUnknownTools(server.server, ordered, specTools, policyRefusal);
  for (const tool of ordered) {
    const { inputSchema, listedOutput, outputValidator } = toolSchemasOf(tool);
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        // The schema the client is told about and the one the SDK validates
        // arguments against are the same document, so per-action required
        // arguments are enforced at the protocol boundary.
        inputSchema,
        ...(listedOutput ? { outputSchema: listedOutput } : {}),
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
      },
      async (args: unknown, ctx): Promise<CallToolResult> => {
        const traceparent = traceparentFromMeta(ctx.mcpReq._meta);
        const result = await withProgress(
          ctx.mcpReq._meta?.progressToken,
          (params) => ctx.mcpReq.notify({ method: "notifications/progress", params }),
          () => dispatch(tool.name, args, traceparent ? { traceparent } : undefined)
        );
        return outputValidator ? holdToOutputSchema(tool.name, outputValidator, result) : result;
      }
    );
  }
}
