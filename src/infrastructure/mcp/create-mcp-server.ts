import { McpServer } from "@modelcontextprotocol/server";
import type { SpecTool } from "../tools/compound/shared/spec";
import { registerPrompts } from "./prompts";
import { type PublicTool, registerPublicTools, type ToolCallDispatch } from "./register-tools";
import { type RegisterResourcesDeps, registerResources } from "./resources";
import { SERVER_INSTRUCTIONS } from "./server-instructions";
import type { PolicyRefusal } from "./unknown-tool";

export interface McpServerDeps {
  name: string;
  version: string;
  tools: readonly PublicTool[];
  /** Tools built from action specs (`compound/tools` `specTools`). */
  specTools?: readonly SpecTool[];
  dispatch: ToolCallDispatch;
  /** Permission-policy check run before argument validation (`ToolDispatcher.policyRefusal`). */
  policyRefusal?: PolicyRefusal;
  resources: RegisterResourcesDeps;
}

/**
 * Builds one fully registered MCP server: tools, resources and prompts.
 *
 * `serveStdio` takes a FACTORY, not an instance. It calls it once per
 * connection and once more for the `server/discover` probe that MCP
 * 2026-07-28 clients send first; a probe instance is closed again when the
 * client falls back to the 2025 `initialize` handshake. A factory that hands
 * out one shared instance would therefore have its server closed under the
 * connection that follows, so every call here constructs a fresh one.
 *
 * Built WITHOUT `capabilities.tools`: the SDK installs `tools/call` as soon as
 * it sees that capability, before the unknown-tool guard can wrap it.
 * `registerPublicTools` declares the capability once the guard is in place.
 */
export function createMcpServer(deps: McpServerDeps): McpServer {
  const server = new McpServer(
    { name: deps.name, version: deps.version },
    { capabilities: { resources: {}, prompts: {} }, instructions: SERVER_INSTRUCTIONS }
  );
  registerPublicTools(server, deps.tools, deps.dispatch, deps.specTools, deps.policyRefusal);
  registerResources(server, deps.resources);
  registerPrompts(server);
  return server;
}
