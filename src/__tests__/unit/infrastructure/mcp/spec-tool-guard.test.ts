import { Client } from "@modelcontextprotocol/client";
import {
  fromJsonSchema,
  InMemoryTransport,
  type JsonSchemaType,
  McpServer,
} from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { guardUnknownTools } from "../../../../infrastructure/mcp/unknown-tool";
import { specTools } from "../../../../infrastructure/tools/compound/tools";
import { ToolRegistry } from "../../../../infrastructure/tools/ToolRegistry";

const publicTools = ToolRegistry.getInstance().getToolsForMCP();

async function connectedClient() {
  const server = new McpServer({ name: "t", version: "0" }, { capabilities: {} });
  guardUnknownTools(server.server, publicTools, specTools);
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

const textOf = (result: { content?: unknown }) =>
  (result.content as Array<{ text: string }>)[0].text;

describe("guard for tools built from action specs", () => {
  it("answers an unknown parameter by naming it and listing the action's valid parameters", async () => {
    const { client, handler } = await connectedClient();

    const result = await client.callTool({
      name: "manage_labels",
      arguments: { action: "list", per_page: 5 },
    });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("'per_page'");
    expect(textOf(result)).toContain("limit, cursor, view");
    expect(result._meta?.error).toMatchObject({ code: "InvalidArguments", action: "list" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("names the missing required parameter and the mistyped one", async () => {
    const { client, handler } = await connectedClient();

    const missing = await client.callTool({
      name: "manage_labels",
      arguments: { action: "create" },
    });
    const mistyped = await client.callTool({
      name: "manage_labels",
      arguments: { action: "list", limit: "ten" },
    });

    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("Missing required parameter 'name'");
    expect(mistyped.isError).toBe(true);
    expect(textOf(mistyped)).toContain("'limit' must be number");
    expect(handler).not.toHaveBeenCalled();
  });

  it("still lists valid actions for a bad action and runs a valid call", async () => {
    const { client, handler } = await connectedClient();

    const bad = await client.callTool({ name: "manage_labels", arguments: { action: "delete" } });
    expect(textOf(bad)).toContain("Valid actions: list, create");

    const ok = await client.callTool({
      name: "manage_labels",
      arguments: { action: "create", name: "bug", color: "#ff0000" },
    });
    expect(ok.isError).toBeFalsy();
    expect(handler).toHaveBeenCalledOnce();
  });

  it("leaves tools that are not spec tools to the existing validation", async () => {
    const { client, handler } = await connectedClient();

    const result = await client.callTool({
      name: "manage_milestones",
      arguments: { action: "list" },
    });

    expect(result.isError).toBeFalsy();
    expect(handler).toHaveBeenCalledOnce();
  });
});
