import { INTERNAL_ERROR, METHOD_NOT_FOUND, ProtocolError } from "@modelcontextprotocol/server";
import { MCP_TOOL_GROUPS, MCP_TOOL_PRESET } from "../../env";

/** v2 compatibility aliases (McpError -> ProtocolError, ErrorCode enum -> constants). */
const McpError = ProtocolError;
const ErrorCode = { InternalError: INTERNAL_ERROR, MethodNotFound: METHOD_NOT_FOUND } as const;

import {
  type CompoundToolDef,
  compoundToolDefinitions,
  type McpToolListing,
  toMcpTool,
} from "./compound/compound-tool-definitions";
import { presetAllows, type ToolPreset } from "./compound/tool-presets";
import type { ToolDefinition } from "./ToolValidator";

/**
 * Central registry of the tools MCP clients can call: the compound tools.
 *
 * A granular name (`list_projects`) is not registered anywhere: `getTool` returns
 * undefined for it and the caller answers with the unknown-tool hint
 * (`legacy-tool-replacements.ts`).
 */
export class ToolRegistry {
  private static _instance: ToolRegistry;

  /** Compound tools — the tools exposed to MCP clients */
  private _publicTools: Map<string, CompoundToolDef>;

  private _executors: Map<string, (args: unknown) => Promise<unknown>>;

  /** Which capability groups are enabled for MCP exposure */
  private _enabledGroups: Set<string>;

  private constructor() {
    this._publicTools = new Map();
    this._executors = new Map();

    // Parse MCP_TOOL_GROUPS env var (default: expose all groups)
    const groups = MCP_TOOL_GROUPS || "all";
    this._enabledGroups =
      groups === "all"
        ? new Set<string>(["core", "ai", "agents", "events", "system"])
        : new Set(groups.split(",").map((g) => g.trim()));

    this.registerCompoundTools();
  }

  /**
   * Get the singleton instance
   */
  public static getInstance(): ToolRegistry {
    if (!ToolRegistry._instance) {
      ToolRegistry._instance = new ToolRegistry();
    }
    return ToolRegistry._instance;
  }

  /**
   * Register a compound tool for MCP exposure
   */
  public registerCompoundTool(tool: CompoundToolDef): void {
    if (this._publicTools.has(tool.name)) {
      process.stderr.write(
        `Compound tool '${tool.name}' is already registered and will be overwritten.\n`
      );
    }
    this._publicTools.set(tool.name, tool);
  }

  /**
   * Register an executor function for a tool by name.
   * Executors registered here take priority over ToolDefinition.execute.
   */
  public registerExecutor<TArgs>(
    toolName: string,
    executor: (args: TArgs) => Promise<unknown>
  ): void {
    // Arguments are validated against the tool's schema in `dispatchTool` before
    // they reach `execute`, so the executor's declared `TArgs` holds at call time.
    this._executors.set(toolName, executor as (args: unknown) => Promise<unknown>);
  }

  /**
   * Execute a tool by name. Dispatch priority:
   * 1. Registered executor (via registerExecutor)
   * 2. Public (compound) ToolDefinition.execute property
   * 3. Throws McpError(MethodNotFound)
   */
  public async execute(toolName: string, args: unknown): Promise<unknown> {
    const executor = this._executors.get(toolName);
    if (executor) {
      return executor(args);
    }
    const tool = this._publicTools.get(toolName);
    if (tool?.execute) {
      return tool.execute(args);
    }
    throw new McpError(ErrorCode.MethodNotFound, `Tool handler not implemented: ${toolName}`);
  }

  /**
   * Get a compound tool by name
   */
  public getTool<T>(name: string): ToolDefinition<T> | undefined {
    return this._publicTools.get(name) as ToolDefinition<T> | undefined;
  }

  /**
   * Names of every registered executor.
   *
   * An executor is only reachable through `execute(toolName)`, and the only
   * caller passes the name of a tool an MCP client called - so a registered
   * executor whose name is not a public tool name can never run. Exposing the
   * names lets a test pin that invariant instead of leaving it to be
   * re-derived by inspection.
   */
  public getExecutorNames(): string[] {
    return Array.from(this._executors.keys());
  }

  /**
   * Convert compound tools to MCP format for list_tools response.
   * Only returns tools that are in `preset` (default: the `MCP_TOOL_PRESET` of this
   * process) AND in an enabled capability group.
   * discover_tools is always included regardless of the group filter.
   */
  public getToolsForMCP(preset: ToolPreset = MCP_TOOL_PRESET): McpToolListing[] {
    const tools: CompoundToolDef[] = [];
    for (const tool of this._publicTools.values()) {
      if (!presetAllows(preset, tool.name)) {
        continue;
      }
      if (tool.name === "discover_tools" || this._enabledGroups.has(tool.group)) {
        tools.push(tool);
      }
    }
    return tools.map(toMcpTool);
  }

  /**
   * Register the compound tools for MCP exposure.
   */
  private registerCompoundTools(): void {
    for (const tool of compoundToolDefinitions) {
      this.registerCompoundTool(tool);
    }
  }
}
