import { INVALID_PARAMS, ProtocolError } from "@modelcontextprotocol/server";
import { findToolReplacement } from "../tools/compound/legacy-tool-replacements";

const MAX_SUGGESTIONS = 5;

/** Structured hint carried in the JSON-RPC error `data` for a retired granular tool name. */
export interface UnknownToolData {
  tool: string;
  replacementTool?: string;
  replacementAction?: string;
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
  if (replacement && publicToolNames.includes(replacement.replacementTool)) {
    const { replacementTool, replacementAction } = replacement;
    const data: UnknownToolData = { tool: name, replacementTool, replacementAction };
    return new ProtocolError(
      INVALID_PARAMS,
      `Tool '${name}' is not available. Use tool '${replacementTool}' with {"action": "${replacementAction}"}.`,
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

type ToolCallHandler = (request: { params: { name: string } }, ctx: unknown) => unknown;

/**
 * Makes `tools/call` answer an unknown tool name with `unknownToolError`.
 *
 * The SDK rejects an unknown name itself, with a bare "Tool x not found",
 * before any handler of ours runs. It installs its `tools/call` handler on
 * the inner `Server` the first time a tool is registered, so this wraps
 * `setRequestHandler` on that server — call it BEFORE the first
 * `registerTool` — and checks the name against `publicToolNames` first.
 */
export function guardUnknownTools(
  server: { setRequestHandler: unknown },
  publicToolNames: readonly string[]
): void {
  const known = new Set(publicToolNames);
  const original = (server.setRequestHandler as (m: string, h: ToolCallHandler) => void).bind(
    server
  );
  server.setRequestHandler = (method: string, handler: ToolCallHandler) =>
    original(
      method,
      method === "tools/call"
        ? (request, ctx) => {
            if (!known.has(request.params.name)) {
              throw unknownToolError(request.params.name, publicToolNames);
            }
            return handler(request, ctx);
          }
        : handler
    );
}
