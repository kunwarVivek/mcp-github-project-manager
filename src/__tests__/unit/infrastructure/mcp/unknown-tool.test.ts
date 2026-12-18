import { Client } from "@modelcontextprotocol/client";
import {
  fromJsonSchema,
  INVALID_PARAMS,
  InMemoryTransport,
  type JsonSchemaType,
  McpServer,
  ProtocolError,
} from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { guardUnknownTools, unknownToolError } from "../../../../infrastructure/mcp/unknown-tool";
import {
  findToolReplacement,
  listLegacyToolNames,
} from "../../../../infrastructure/tools/compound/legacy-tool-replacements";
import { TOOL_SCHEMA_VERSIONS } from "../../../../infrastructure/tools/compound/schema-version";
import { specTools } from "../../../../infrastructure/tools/compound/tools";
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

  it("gives the generic unknown-tool answer for create_roadmap, which has no replacement", () => {
    const error = unknownToolError("create_roadmap", publicNames);

    expect(findToolReplacement("create_roadmap")).toBeUndefined();
    expect((error.data as { replacementTool?: string }).replacementTool).toBeUndefined();
    expect(error.message).toContain("discover_tools");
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
  it("only points at compound tools and actions that exist", () => {
    for (const legacy of listLegacyToolNames()) {
      const replacement = findToolReplacement(legacy);
      expect(replacement).toBeDefined();
      const { tool: replacementTool, action: replacementAction } = replacement ?? {
        tool: "",
        action: "",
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

describe("guardUnknownTools on a real McpServer", () => {
  // Built the way src/index.ts builds it: McpServer without `capabilities.tools`,
  // guard, then registerTool. The SDK installs tools/call in the constructor when
  // it sees `capabilities.tools`, which made a later guard a silent no-op.
  async function connectedClient(capabilities: { tools?: object }, specs: typeof specTools = []) {
    const server = new McpServer({ name: "t", version: "0" }, { capabilities });
    guardUnknownTools(server.server, publicTools, specs);
    const handler = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
    for (const tool of publicTools) {
      server.registerTool(
        tool.name,
        { inputSchema: fromJsonSchema(tool.inputSchema as JsonSchemaType) },
        handler
      );
    }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return { client, handler };
  }

  it("tells a client calling a retired granular tool which compound tool and action to use", async () => {
    const { client, handler } = await connectedClient({});

    await expect(client.callTool({ name: "list_projects", arguments: {} })).rejects.toThrow(
      /manage_project.*"action": "list"/
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it("lists the tool's valid actions when the action is not one of them", async () => {
    const { client, handler } = await connectedClient({});

    const result = await client.callTool({
      name: "manage_milestones",
      arguments: { action: "frobnicate" },
    });

    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text).toContain("frobnicate");
    for (const action of actionsOf("manage_milestones")) expect(text).toContain(action);
    expect(handler).not.toHaveBeenCalled();
  });

  it("invalid action and strict-schema violation both carry _meta.error.code and _meta.schemaVersion", async () => {
    const { client } = await connectedClient({}, specTools);

    const badAction = await client.callTool({
      name: "manage_labels",
      arguments: { action: "frobnicate" },
    });
    const badArgs = await client.callTool({
      name: "manage_labels",
      arguments: { action: "list", per_page: 5 },
    });

    for (const result of [badAction, badArgs]) {
      expect(result.isError).toBe(true);
      expect(result._meta?.error).toMatchObject({
        code: "InvalidArguments",
        tool: "manage_labels",
      });
      expect(result._meta?.schemaVersion).toBe(TOOL_SCHEMA_VERSIONS.manage_labels);
    }
  });

  it("runs a valid call untouched", async () => {
    const { client } = await connectedClient({});

    const result = await client.callTool({
      name: "manage_milestones",
      arguments: { action: "list" },
    });

    expect(result.isError).toBeFalsy();
  });

  it("is a no-op when tools/call was already installed by capabilities.tools (why index.ts omits it)", async () => {
    const { client } = await connectedClient({ tools: {} });

    const result = await client.callTool({ name: "list_projects", arguments: {} }).catch((e) => e);

    expect(String(result.message ?? result)).not.toContain("manage_project");
  });
});
