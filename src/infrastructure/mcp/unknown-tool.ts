import { type CallToolResult, INVALID_PARAMS, ProtocolError } from "@modelcontextprotocol/server";
import { findToolReplacement } from "../tools/compound/legacy-tool-replacements";
import { TOOL_SCHEMA_VERSIONS } from "../tools/compound/schema-version";
import { explainInvalidCall, type SpecTool } from "../tools/compound/shared/spec";

const MAX_SUGGESTIONS = 5;

/** Structured hint carried in the JSON-RPC error `data` for a retired granular tool name. */
export interface UnknownToolData {
  tool: string;
  replacementTool?: string;
  replacementAction?: string;
  /** Present when the replacement is not a like-for-like swap. */
  note?: string;
  suggestions?: string[];
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[b.length];
}

/** Up to `limit` tool names closest to `name`: shared word first, then edit distance. */
export function closestToolNames(
  name: string,
  candidates: readonly string[],
  limit = MAX_SUGGESTIONS
): string[] {
  const words = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const scored = candidates.map((candidate) => {
    const candidateWords = candidate.toLowerCase().split("_");
    const sharedWords = words.filter((w) => candidateWords.includes(w)).length;
    return { candidate, sharedWords, distance: editDistance(name.toLowerCase(), candidate) };
  });
  scored.sort(
    (x, y) =>
      y.sharedWords - x.sharedWords ||
      x.distance - y.distance ||
      x.candidate.localeCompare(y.candidate)
  );
  return scored.slice(0, limit).map((s) => s.candidate);
}

/**
 * The JSON-RPC error for a `tools/call` naming a tool the server does not
 * expose. Code is `INVALID_PARAMS` (-32602), what the MCP spec prescribes for
 * an unknown tool. A retired granular name is answered with the compound tool
 * and action to call instead; anything else with the closest tool names and a
 * pointer to `discover_tools`. The name is never executed.
 */
export function unknownToolError(name: string, publicToolNames: readonly string[]): ProtocolError {
  const replacement = findToolReplacement(name);
  if (replacement && publicToolNames.includes(replacement.tool)) {
    const { tool: replacementTool, action: replacementAction, note } = replacement;
    const data: UnknownToolData = {
      tool: name,
      replacementTool,
      replacementAction,
      ...(note ? { note } : {}),
    };
    return new ProtocolError(
      INVALID_PARAMS,
      `Tool '${name}' is not available. Use tool '${replacementTool}' with {"action": "${replacementAction}"}.${note ? ` ${note}` : ""}`,
      data
    );
  }
  const suggestions = closestToolNames(name, publicToolNames);
  const data: UnknownToolData = { tool: name, suggestions };
  return new ProtocolError(
    INVALID_PARAMS,
    `Tool '${name}' not found. Closest tools: ${suggestions.join(", ")}. Call tool 'discover_tools' to list every tool and its actions.`,
    data
  );
}

type ToolCallRequest = { params: { name: string; arguments?: unknown } };
type ToolCallHandler = (request: ToolCallRequest, ctx: unknown) => unknown;

/** A public tool as the guard needs it: its name and the JSON Schema it advertises. */
export interface GuardedTool {
  name: string;
  inputSchema: unknown;
}

/** The allowed `action` values a compound tool's input schema declares (empty when it has none). */
export function actionsOfSchema(inputSchema: unknown): string[] {
  const action = (inputSchema as { properties?: { action?: { enum?: unknown } } } | undefined)
    ?.properties?.action;
  return Array.isArray(action?.enum) ? action.enum.filter((a) => typeof a === "string") : [];
}

/** Stable `_meta.error.code` of a call whose arguments do not satisfy the tool's schema. */
export const INVALID_ARGUMENTS_CODE = "InvalidArguments";

/**
 * The tool error for a call whose `action` is missing or not one of the tool's
 * actions. The SDK's own message ("must be equal to one of the allowed
 * values") does not say which values are allowed.
 */
export function invalidActionResult(tool: string, received: unknown, actions: readonly string[]) {
  const got =
    typeof received === "string" ? `Invalid action '${received}'` : "Missing required 'action'";
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `${got} for tool '${tool}'. Valid actions: ${actions.join(", ")}.`,
      },
    ],
    _meta: {
      error: {
        code: INVALID_ARGUMENTS_CODE,
        tool,
        action: received,
        validActions: [...actions],
      } as Record<string, unknown>,
    },
  };
}

/**
 * The tool error for a call to a spec tool whose arguments are wrong, with the
 * per-parameter explanation of `explainInvalidCall`.
 */
export function invalidArgumentsResult(tool: string, action: string, explanation: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: explanation }],
    _meta: { error: { code: INVALID_ARGUMENTS_CODE, tool, action } },
  };
}

/** A guard-path result carrying the tool's contract version, as `ToolDispatcher` stamps every other result. */
function withSchemaVersion<T extends { _meta?: Record<string, unknown> }>(
  tool: string,
  result: T
): T {
  if (!Object.hasOwn(TOOL_SCHEMA_VERSIONS, tool)) return result;
  return { ...result, _meta: { ...result._meta, schemaVersion: TOOL_SCHEMA_VERSIONS[tool] } };
}

/** The permission-policy refusal for a call (`undefined` = policy allows it); the dispatcher owns the rules. */
export type PolicyRefusal = (toolName: string, args: unknown) => CallToolResult | undefined;

/**
 * Makes `tools/call` answer an unknown tool name with `unknownToolError`, an
 * invalid `action` with the list of valid ones and, for a tool built from
 * action specs (`specTools`), invalid arguments with what is unknown, missing
 * or mistyped. The spec check runs on the zod schema BEFORE the SDK's JSON
 * Schema validation, whose messages name no valid parameter.
 *
 * The SDK rejects an unknown name itself, with a bare "Tool x not found",
 * before any handler of ours runs. `McpServer` installs its `tools/call`
 * handler on the inner `Server` as soon as its constructor sees
 * `capabilities.tools` (or, failing that, on the first `registerTool`), so this
 * wraps `setRequestHandler` on that server and MUST run before that happens:
 * construct the `McpServer` WITHOUT `capabilities.tools`, call this, then
 * `registerTool`. A wrapper installed after the handler is a silent no-op.
 */
export function guardUnknownTools(
  server: { setRequestHandler: unknown },
  tools: readonly GuardedTool[],
  specTools: readonly SpecTool[] = [],
  policyRefusal?: PolicyRefusal
): void {
  const publicToolNames = tools.map((t) => t.name);
  const specToolsByName = new Map(specTools.map((t) => [t.name, t]));
  const actionsByTool = new Map(tools.map((t) => [t.name, actionsOfSchema(t.inputSchema)]));
  const original = (server.setRequestHandler as (m: string, h: ToolCallHandler) => void).bind(
    server
  );
  server.setRequestHandler = (method: string, handler: ToolCallHandler) =>
    original(
      method,
      method === "tools/call"
        ? (request, ctx) => {
            const { name, arguments: args } = request.params;
            const actions = actionsByTool.get(name);
            if (!actions) throw unknownToolError(name, publicToolNames);
            if (actions.length > 0) {
              const action = (args as { action?: unknown } | undefined)?.action;
              if (typeof action !== "string" || !actions.includes(action)) {
                return withSchemaVersion(name, invalidActionResult(name, action, actions));
              }
              const specTool = specToolsByName.get(name);
              const explanation = specTool && explainInvalidCall(specTool, args);
              // The permission policy answers before argument validation: a forbidden action
              // is PolicyDenied whatever its arguments look like.
              if (explanation) {
                return (
                  policyRefusal?.(name, args) ??
                  withSchemaVersion(name, invalidArgumentsResult(name, action, explanation))
                );
              }
            }
            return handler(request, ctx);
          }
        : handler
    );
}
