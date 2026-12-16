import { Client } from "@modelcontextprotocol/client";
import { INVALID_PARAMS, InMemoryTransport, ProtocolError } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { describe, expect, it, vi } from "vitest";
import type { AgentStore } from "../../../../infrastructure/agent/AgentStore";
import type { ILogger } from "../../../../infrastructure/logger/index";
import {
  createMcpServer,
  type McpServerDeps,
} from "../../../../infrastructure/mcp/create-mcp-server";
import type { ToolCallDispatch } from "../../../../infrastructure/mcp/register-tools";
import { ToolDispatcher } from "../../../../infrastructure/mcp/ToolDispatcher";
import { parseTraceparent, traceparentFromMeta } from "../../../../infrastructure/mcp/traceparent";
import { getCorrelationId } from "../../../../infrastructure/observability/CorrelationContext";
import type { MutationAuditLog } from "../../../../infrastructure/observability/MutationAuditLog";
import { ToolRegistry } from "../../../../infrastructure/tools/ToolRegistry";
import type { ToolDefinition } from "../../../../infrastructure/tools/ToolValidator";
import type { AIServiceFactory } from "../../../../services/ai/AIServiceFactory";
import type { ProjectManagementService } from "../../../../services/ProjectManagementService";

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const TRACEPARENT = `00-${TRACE_ID}-00f067aa0ba902b7-01`;

const publicTools = ToolRegistry.getInstance().getToolsForMCP();

const silentLogger: ILogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as ILogger;

function serverDeps(
  tools = publicTools,
  dispatch: ToolCallDispatch = vi.fn(okResult)
): McpServerDeps {
  return {
    name: "github-project-manager",
    version: "9.9.9",
    tools,
    dispatch,
    resources: {
      service: {} as ProjectManagementService,
      toolRegistry: { getToolsForMCP: () => tools } as unknown as ToolRegistry,
      agentStore: { listAgents: async () => [] } as unknown as AgentStore,
      aiFactory: {} as AIServiceFactory,
      logger: silentLogger,
      serverVersion: "9.9.9",
    },
  };
}

async function okResult() {
  // Results are held to the tool's output contract: a bare `content` is an OutputContractViolation.
  return {
    content: [{ type: "text" as const, text: "ran" }],
    structuredContent: { ok: true, data: {} },
  };
}

/** The production construction (`createMcpServer`) behind a real Client. */
async function connect(tools = publicTools, dispatch = vi.fn(okResult)) {
  const server = createMcpServer(serverDeps(tools, dispatch));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, server, dispatch };
}

describe("tools/list determinism", () => {
  it("lists tools sorted by name, whatever order the registry yields them in", async () => {
    const { client } = await connect([...publicTools].reverse());

    const names = (await client.listTools()).tools.map((t) => t.name);

    expect(names).toEqual([...publicTools.map((t) => t.name)].sort());
  });

  it("returns byte-identical listings for the same surface so clients can cache them", async () => {
    const forward = await connect(publicTools);
    const reversed = await connect([...publicTools].reverse());

    const a = JSON.stringify((await forward.client.listTools()).tools);
    const b = JSON.stringify((await reversed.client.listTools()).tools);
    const again = JSON.stringify((await forward.client.listTools()).tools);

    expect(a).toBe(again);
    expect(a).toBe(b);
  });

  it("keeps enum and required array order: only object keys are canonicalised", async () => {
    const { client } = await connect(publicTools);
    const listed = (await client.listTools()).tools;

    for (const tool of publicTools) {
      const wire = listed.find((t) => t.name === tool.name);
      const original = tool.inputSchema as { properties?: { action?: { enum?: string[] } } };
      const advertised = wire?.inputSchema as { properties?: { action?: { enum?: string[] } } };
      expect(advertised.properties?.action?.enum).toEqual(original.properties?.action?.enum);
    }
  });
});

describe("resources/read of an unknown URI", () => {
  it("answers JSON-RPC -32602 with the requested URI in data, not a generic error", async () => {
    const { client } = await connect();

    const error = await client.readResource({ uri: "github://nope" }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ProtocolError);
    expect((error as ProtocolError).code).toBe(INVALID_PARAMS);
    expect((error as ProtocolError).data).toEqual({ uri: "github://nope" });
  });

  it("still serves the registered resources", async () => {
    const { client } = await connect();

    const result = await client.readResource({ uri: "github://tools" });

    const body = JSON.parse((result.contents[0] as { text: string }).text);
    expect(body.tools.map((t: { name: string }) => t.name)).toEqual(
      [...publicTools.map((t) => t.name)].sort()
    );
  });
});

describe("W3C traceparent", () => {
  it("parses a valid header and rejects malformed or all-zero ids", () => {
    expect(parseTraceparent(TRACEPARENT)).toEqual({
      header: TRACEPARENT,
      traceId: TRACE_ID,
      parentId: "00f067aa0ba902b7",
      sampled: true,
    });
    expect(parseTraceparent(TRACEPARENT.replace(/-01$/, "-00"))?.sampled).toBe(false);
    expect(parseTraceparent(`00-${"0".repeat(32)}-00f067aa0ba902b7-01`)).toBeUndefined();
    expect(parseTraceparent(`00-${TRACE_ID}-${"0".repeat(16)}-01`)).toBeUndefined();
    expect(parseTraceparent(`ff-${TRACE_ID}-00f067aa0ba902b7-01`)).toBeUndefined();
    expect(parseTraceparent(`${TRACEPARENT}-extra`)).toBeUndefined();
    expect(parseTraceparent("garbage")).toBeUndefined();
    expect(parseTraceparent(42)).toBeUndefined();
    expect(traceparentFromMeta(undefined)).toBeUndefined();
  });

  it("hands a request's `_meta.traceparent` to the dispatcher", async () => {
    const { client, dispatch } = await connect();

    await client.callTool({
      name: "discover_tools",
      arguments: { action: "list" },
      _meta: { traceparent: TRACEPARENT },
    });

    expect(dispatch).toHaveBeenCalledOnce();
    const trace = (dispatch.mock.calls[0] as unknown[])[2] as { traceparent: { traceId: string } };
    expect(trace.traceparent.traceId).toBe(TRACE_ID);
  });

  it("ignores a malformed `traceparent` instead of failing the call", async () => {
    const { client, dispatch } = await connect();

    const result = await client.callTool({
      name: "discover_tools",
      arguments: { action: "list" },
      _meta: { traceparent: "not-a-traceparent" },
    });

    expect(result.isError).toBeFalsy();
    expect((dispatch.mock.calls[0] as unknown[])[2]).toBeUndefined();
  });

  describe("in ToolDispatcher", () => {
    function dispatcherSeeing(seen: Array<string | undefined>) {
      const tool = {
        name: "probe",
        description: "",
        schema: { safeParse: (v: unknown) => ({ success: true, data: v }) },
        handler: async () => ({}),
      } as unknown as ToolDefinition<unknown>;
      return new ToolDispatcher({
        registry: {
          getTool: <T>() => tool as unknown as ToolDefinition<T>,
          execute: async () => {
            seen.push(getCorrelationId());
            return { ok: true };
          },
        },
        budget: () => {
          throw new Error("budget must not be touched");
        },
        audit: {
          trackMutation: async (_e: unknown, fn: () => unknown) => fn(),
        } as unknown as MutationAuditLog,
        logger: silentLogger,
      });
    }

    it("uses the caller's trace id as the correlation id of the call", async () => {
      const seen: Array<string | undefined> = [];

      await dispatcherSeeing(seen).dispatch(
        "probe",
        {},
        { traceparent: parseTraceparent(TRACEPARENT) }
      );

      expect(seen).toEqual([TRACE_ID]);
    });

    it("mints its own correlation id when no traceparent was sent", async () => {
      const seen: Array<string | undefined> = [];

      await dispatcherSeeing(seen).dispatch("probe", {});

      expect(seen[0]).toMatch(/^[0-9a-f-]{36}$/);
      expect(seen[0]).not.toBe(TRACE_ID);
    });
  });
});

describe("server/discover and the serveStdio server factory", () => {
  // serveStdio calls the factory once for a server/discover probe and again for
  // the connection; a probe instance is closed when the client falls back to
  // `initialize`. Each call must therefore yield a fresh, fully registered server.
  async function openStdioConnection() {
    const factory = vi.fn(() => createMcpServer(serverDeps()));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(factory, { transport: serverSide });
    const received: Array<{ id?: number; result?: Record<string, unknown>; error?: unknown }> = [];
    clientSide.onmessage = (message) => received.push(message as (typeof received)[number]);
    await clientSide.start();
    const request = async (id: number, method: string, params: Record<string, unknown>) => {
      await clientSide.send({ jsonrpc: "2.0", id, method, params });
      await vi.waitFor(() => expect(received.some((m) => m.id === id)).toBe(true));
      return received.find((m) => m.id === id);
    };
    return { factory, handle, request };
  }

  it("answers a 2026-07-28 server/discover probe with the server identity and capabilities", async () => {
    const { request, handle } = await openStdioConnection();

    const response = await request(1, "server/discover", {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "c", version: "0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    });

    expect(response?.error).toBeUndefined();
    expect(response?.result).toMatchObject({
      _meta: {
        "io.modelcontextprotocol/serverInfo": { name: "github-project-manager", version: "9.9.9" },
      },
      capabilities: {
        tools: expect.anything(),
        resources: expect.anything(),
        prompts: expect.anything(),
      },
    });
    await handle.close();
  });

  it("still serves a 2025 client that probed first and fell back to initialize", async () => {
    const { request, factory, handle } = await openStdioConnection();
    await request(1, "server/discover", {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "c", version: "0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    });

    const init = await request(2, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "c", version: "0" },
    });
    const listed = await request(3, "tools/list", {});

    expect(init?.result).toMatchObject({ serverInfo: { name: "github-project-manager" } });
    const names = ((listed?.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
    expect(names).toEqual([...publicTools.map((t) => t.name)].sort());
    // probe instance + the connection's own instance: never one shared server
    expect(factory.mock.calls.length).toBeGreaterThanOrEqual(2);
    await handle.close();
  });
});
