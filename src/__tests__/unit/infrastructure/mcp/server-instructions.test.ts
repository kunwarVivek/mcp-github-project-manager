import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { createMcpServer } from "../../../../infrastructure/mcp/create-mcp-server";
import { SERVER_INSTRUCTIONS } from "../../../../infrastructure/mcp/server-instructions";
import {
  compoundToolDefinitions,
  toMcpTool,
} from "../../../../infrastructure/tools/compound/compound-tool-definitions";
import { actionsOf } from "../../../../infrastructure/tools/compound/shared/spec";
import { specTools } from "../../../../infrastructure/tools/compound/tools";

describe("server instructions", () => {
  it("are a short brief, not a manual", () => {
    const lines = SERVER_INSTRUCTIONS.split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(15);
    expect(lines.length).toBeLessThanOrEqual(25);
  });

  it("only send the caller to tools and actions that exist", () => {
    const published = new Map(
      compoundToolDefinitions.map((def) => {
        const listing = toMcpTool(def);
        const actions = (listing.inputSchema as { properties?: { action?: { enum?: string[] } } })
          .properties?.action?.enum;
        return [def.name, actions ?? []] as const;
      })
    );
    const refs = [...SERVER_INSTRUCTIONS.matchAll(/`([a-z_]+)\.([a-z_]+)`/g)].map(
      (m) => [m[1] as string, m[2] as string] as const
    );
    expect(refs.length).toBeGreaterThan(5);
    for (const [tool, action] of refs) {
      expect(published.has(tool), `${tool} is not a tool`).toBe(true);
      // Tools built from specs are the ones whose actions are final.
      const spec = specTools.find((t) => t.name === tool);
      if (spec) expect(actionsOf(spec), `${tool}.${action}`).toContain(action);
    }
  });

  it("reach a client in the initialize result", async () => {
    const server = createMcpServer({
      name: "t",
      version: "0",
      tools: [],
      dispatch: vi.fn(),
      resources: {} as never,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "c", version: "0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
  });
});
