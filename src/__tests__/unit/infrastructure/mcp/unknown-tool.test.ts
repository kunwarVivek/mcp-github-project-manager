import { INVALID_PARAMS, ProtocolError } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { guardUnknownTools, unknownToolError } from "../../../../infrastructure/mcp/unknown-tool";
import {
  findToolReplacement,
  listLegacyToolNames,
} from "../../../../infrastructure/tools/compound/legacy-tool-replacements";
import { ToolRegistry } from "../../../../infrastructure/tools/ToolRegistry";

const publicTools = ToolRegistry.getInstance().getToolsForMCP();
const publicNames = publicTools.map((t) => t.name);

function actionsOf(toolName: string): string[] {
  const tool = publicTools.find((t) => t.name === toolName);
  const schema = tool?.inputSchema as
    | { properties?: Record<string, { enum?: string[] }> }
    | undefined;
  return schema?.properties?.action?.enum ?? [];
}

describe("unknownToolError", () => {
  it("tells a caller of a retired granular name which compound tool and action to call", () => {
    const error = unknownToolError("list_projects", publicNames);

    expect(error).toBeInstanceOf(ProtocolError);
    expect(error.code).toBe(INVALID_PARAMS);
    expect(error.message).toContain("manage_project");
    expect(error.message).toContain('"action": "list"');
    expect(error.data).toEqual({
      tool: "list_projects",
      replacementTool: "manage_project",
      replacementAction: "list",
    });
  });

  it("maps agent orchestration names whose compound action is spelled differently", () => {
    const error = unknownToolError("register_agent", publicNames);

    expect(error.data).toMatchObject({
      replacementTool: "agent_work",
      replacementAction: "register",
    });
    expect(unknownToolError("get_agent_metrics", publicNames).data).toMatchObject({
      replacementTool: "agent_manage",
      replacementAction: "get_metrics",
    });
  });

  it("suggests close tool names and points to discover_tools for a name it does not know", () => {
    const error = unknownToolError("manage_projects", publicNames);

    const data = error.data as { suggestions: string[]; replacementTool?: string };
    expect(data.replacementTool).toBeUndefined();
    expect(data.suggestions.length).toBeLessThanOrEqual(5);
    expect(data.suggestions[0]).toBe("manage_project");
    expect(data.suggestions.every((s) => publicNames.includes(s))).toBe(true);
    expect(error.message).toContain("manage_project");
    expect(error.message).toContain("discover_tools");
  });

  it("still gives suggestions and the discover_tools hint for gibberish", () => {
    const error = unknownToolError("zzzqqq", publicNames);

    expect((error.data as { suggestions: string[] }).suggestions).toHaveLength(5);
    expect(error.message).toContain("discover_tools");
  });
});

describe("legacy tool replacement table", () => {
  it("covers every granular tool the registry still holds", () => {
    const granular = ToolRegistry.getInstance()
      .getAllTools()
      .map((t) => t.name);
    const missing = granular.filter((name) => !findToolReplacement(name));

    expect(missing, `granular tools with no replacement: ${missing.join(", ")}`).toEqual([]);
  });

  it("only points at compound tools and actions that exist", () => {
    for (const legacy of listLegacyToolNames()) {
      const replacement = findToolReplacement(legacy);
      expect(replacement).toBeDefined();
      const { replacementTool, replacementAction } = replacement ?? {
        replacementTool: "",
        replacementAction: "",
      };
      expect(publicNames, `${legacy} -> unknown tool ${replacementTool}`).toContain(
        replacementTool
      );
      expect(
        actionsOf(replacementTool),
        `${legacy} -> ${replacementTool} has no action ${replacementAction}`
      ).toContain(replacementAction);
    }
  });
});

describe("guardUnknownTools", () => {
  function installedToolsCallHandler() {
    const handlers = new Map<string, (request: unknown, ctx: unknown) => unknown>();
    const server = {
      setRequestHandler: (method: string, handler: (request: unknown, ctx: unknown) => unknown) => {
        handlers.set(method, handler);
      },
    };
    guardUnknownTools(server, publicNames);
    const sdkHandler = vi.fn(() => "sdk result");
    const otherHandler = vi.fn(() => "list result");
    server.setRequestHandler("tools/call", sdkHandler);
    server.setRequestHandler("tools/list", otherHandler);
    return { handlers, sdkHandler, otherHandler };
  }

  it("rejects a legacy name before the SDK handler runs", () => {
    const { handlers, sdkHandler } = installedToolsCallHandler();

    expect(() => handlers.get("tools/call")?.({ params: { name: "register_agent" } }, {})).toThrow(
      /agent_work.*"action": "register"/
    );
    expect(sdkHandler).not.toHaveBeenCalled();
  });

  it("leaves a valid compound tool call untouched", () => {
    const { handlers, sdkHandler } = installedToolsCallHandler();
    const request = { params: { name: "manage_project", arguments: { action: "list" } } };

    expect(handlers.get("tools/call")?.(request, "ctx")).toBe("sdk result");
    expect(sdkHandler).toHaveBeenCalledWith(request, "ctx");
  });

  it("does not wrap other request handlers", () => {
    const { handlers, otherHandler } = installedToolsCallHandler();

    expect(handlers.get("tools/list")).toBe(otherHandler);
  });
});
