import * as http from "node:http";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import nock from "nock";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentStore } from "../../../../../infrastructure/agent/AgentStore";
import type { EventStore } from "../../../../../infrastructure/events/EventStore";
import type { EventSubscriptionManager } from "../../../../../infrastructure/events/EventSubscriptionManager";
import type { GitHubWebhookHandler } from "../../../../../infrastructure/events/GitHubWebhookHandler";
import type {
  InboundAuthenticator,
  InboundAuthResult,
} from "../../../../../infrastructure/http/auth/InboundAuthenticator";
import { HttpServer } from "../../../../../infrastructure/http/HttpServer";
import type { ILogger } from "../../../../../infrastructure/logger/index";
import { currentPrincipal } from "../../../../../infrastructure/mcp/caller-context";
import { createMcpServer } from "../../../../../infrastructure/mcp/create-mcp-server";
import type { SecurityAuditLog } from "../../../../../infrastructure/observability/SecurityAuditLog";
import { ToolRegistry } from "../../../../../infrastructure/tools/ToolRegistry";
import type { AIServiceFactory } from "../../../../../services/ai/AIServiceFactory";
import type { ProjectManagementService } from "../../../../../services/ProjectManagementService";
import { PUBLISHED_SURFACE } from "../../../../e2e/utils/action-catalog";

const subjects: Record<string, string> = { "Bearer alice": "alice", "Bearer bob": "bob" };

class StubAuthenticator implements InboundAuthenticator {
  async authenticate(header: string | undefined): Promise<InboundAuthResult> {
    if (header === "Bearer open") return { ok: true, method: "unauthenticated" };
    const subject = header ? subjects[header] : undefined;
    if (subject) return { ok: true, method: "oauth", subject };
    return { ok: false, status: 401, reason: "bad_token", error: "invalid_token" };
  }
}

const logger: ILogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const tools = ToolRegistry.getInstance().getToolsForMCP();
const toolName = "manage_issues";

describe("remote MCP over Streamable HTTP (POST /mcp)", () => {
  const started: HttpServer[] = [];
  const clients: Client[] = [];
  /** Every tool call the server executed: who the server believed called, and the echoed marker. */
  const calls: { tool: string; principal: string | undefined; marker: unknown }[] = [];
  let serversBuilt = 0;

  beforeAll(() => {
    nock.enableNetConnect((host) => host.startsWith("127.0.0.1:") || host.startsWith("localhost:"));
  });
  afterAll(() => {
    nock.disableNetConnect();
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => undefined);
    for (const s of started.splice(0)) await s.stop();
    calls.length = 0;
    serversBuilt = 0;
  });

  function build(withMcp: boolean, allowedOrigins: string): HttpServer {
    return new HttpServer(
      {} as unknown as GitHubWebhookHandler,
      { on: vi.fn(), getStats: vi.fn(() => ({})) } as unknown as EventSubscriptionManager,
      { getStats: vi.fn(async () => ({})) } as unknown as EventStore,
      {
        port: 0,
        enableSSE: false,
        trustedProxies: [],
        allowedOrigins,
        credentialsConfigured: true,
        mcpServerFactory: withMcp
          ? (preset) => {
              serversBuilt++;
              return createMcpServer({
                name: "github-project-manager",
                version: "9.9.9",
                tools: ToolRegistry.getInstance().getToolsForMCP(preset),
                dispatch: async (name, args) => {
                  // The delay lets requests from different clients overlap in time.
                  await new Promise((r) => setTimeout(r, 40));
                  const principal = currentPrincipal();
                  calls.push({
                    tool: name,
                    principal,
                    marker: (args as { issueId?: unknown }).issueId,
                  });
                  const text = `ran ${name} for ${principal}`;
                  // Results are held to the tool's output contract, so they carry structuredContent.
                  return {
                    content: [{ type: "text", text }],
                    structuredContent: {
                      ok: true,
                      data: {
                        id: "1",
                        number: 1,
                        title: text,
                        status: "open",
                        labels: [],
                        assignees: [],
                        url: "https://github.com/o/r/issues/1",
                        description: "",
                        createdAt: "2026-01-01T00:00:00Z",
                        updatedAt: "2026-01-01T00:00:00Z",
                      },
                      nextActions: [],
                    },
                  };
                },
                resources: {
                  service: {} as ProjectManagementService,
                  toolRegistry: { getToolsForMCP: () => tools } as unknown as ToolRegistry,
                  agentStore: { listAgents: async () => [] } as unknown as AgentStore,
                  aiFactory: {} as AIServiceFactory,
                  logger,
                  serverVersion: "9.9.9",
                },
              });
            }
          : undefined,
      },
      logger,
      { record: vi.fn() } as unknown as SecurityAuditLog,
      new StubAuthenticator()
    );
  }

  async function start(allowedOrigins = "", withMcp = true): Promise<string> {
    const server = build(withMcp, allowedOrigins);
    await server.start();
    started.push(server);
    return `http://127.0.0.1:${server.getStatus().port}`;
  }

  async function connect(baseUrl: string, token: string, query = ""): Promise<Client> {
    const client = new Client({ name: "remote-test", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp${query}`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      })
    );
    clients.push(client);
    return client;
  }

  const rpc = (url: string, headers: Record<string, string>) =>
    fetch(`${url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

  it("serves the full published tool surface to a real MCP client", async () => {
    const client = await connect(await start(), "alice");

    const listed = (await client.listTools()).tools;

    expect(listed).toHaveLength(PUBLISHED_SURFACE.tools);
    expect(listed.map((t) => t.name).sort()).toEqual(tools.map((t) => t.name).sort());
  });

  it("lists only the tools of the role preset a session asks for", async () => {
    const url = await start();
    const worker = await connect(url, "alice", "?preset=worker");
    const everyone = await connect(url, "bob");

    const workerTools = (await worker.listTools()).tools.map((t) => t.name).sort();

    expect(workerTools).toEqual(
      ["agent_work", "discover_tools", "insights", "manage_issues", "manage_prs"].sort()
    );
    expect((await everyone.listTools()).tools).toHaveLength(PUBLISHED_SURFACE.tools);
  });

  it("refuses a tool outside the session's preset as unknown", async () => {
    const worker = await connect(await start(), "alice", "?preset=reviewer");

    const outcome = await worker
      .callTool({ name: "manage_sprints", arguments: { action: "list" } })
      .then(
        (r) => JSON.stringify(r),
        (e: Error) => e.message
      );

    expect(outcome).toMatch(/unknown|not found/i);
    expect(calls).toEqual([]);
  });

  it("answers an unknown preset with 400 naming the valid ones, running nothing", async () => {
    const url = await start();

    const res = await fetch(`${url}/mcp?preset=intern`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer alice",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("intern");
    for (const name of ["worker", "reviewer", "orchestrator", "pm", "exec", "all"]) {
      expect(body.error).toContain(name);
    }
    expect(serversBuilt).toBe(0);
  });

  it("runs a tool call and attributes it to the authenticated principal", async () => {
    const client = await connect(await start(), "alice");

    const result = await client.callTool({
      name: toolName,
      arguments: { action: "get", issueId: "1" },
    });

    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain("for alice");
    expect(calls).toEqual([{ tool: toolName, principal: "alice", marker: "1" }]);
  });

  it("gates an unauthenticated caller as the anonymous principal, never the stdio operator", async () => {
    const client = await connect(await start(), "open");

    await client.callTool({ name: toolName, arguments: { action: "get", issueId: "1" } });

    expect(calls).toEqual([{ tool: toolName, principal: "anonymous", marker: "1" }]);
  });

  it("keeps concurrent clients apart: each call is attributed to its own caller", async () => {
    const url = await start();
    const [alice, bob] = await Promise.all([connect(url, "alice"), connect(url, "bob")]);
    const call = (c: Client, marker: string) =>
      c.callTool({ name: toolName, arguments: { action: "get", issueId: marker } });

    await Promise.all([
      call(alice, "1"),
      call(bob, "101"),
      call(alice, "2"),
      call(bob, "102"),
      call(alice, "3"),
      call(bob, "103"),
    ]);

    expect(calls).toHaveLength(6);
    for (const c of calls) {
      expect(c.principal).toBe(Number(c.marker) < 100 ? "alice" : "bob");
    }
  });

  it("builds a fresh server per request: nothing is shared between calls", async () => {
    const client = await connect(await start(), "alice");
    const before = serversBuilt;

    await client.listTools();
    await client.listTools();

    expect(serversBuilt).toBeGreaterThanOrEqual(before + 2);
  });

  it("answers an unauthenticated request with 401 and a Bearer challenge, running nothing", async () => {
    const res = await rpc(await start(), {});

    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Bearer");
    expect(serversBuilt).toBe(0);
  });

  it("rejects a browser Origin that is not allowlisted with 403, even with valid credentials", async () => {
    const url = await start("https://app.example.com");

    const evil = await rpc(url, {
      Authorization: "Bearer alice",
      Origin: "https://evil.example.com",
    });
    expect(evil.status).toBe(403);
    expect(serversBuilt).toBe(0);

    const good = await rpc(url, {
      Authorization: "Bearer alice",
      Origin: "https://app.example.com",
    });
    expect(good.status).toBe(200);
  });

  it("rejects a rebound Origin whose Host is not a name this server answers to with 403", async () => {
    const url = await start("");
    const port = new URL(url).port;
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/mcp",
          method: "POST",
          headers: {
            Host: `evil.example:${port}`,
            Origin: `http://evil.example:${port}`,
            Authorization: "Bearer alice",
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on("error", reject);
      req.end("{}");
    });
    expect(status).toBe(403);
    expect(serversBuilt).toBe(0);
  });

  it("has no standing stream: GET /mcp is 405 for an authenticated caller", async () => {
    const res = await fetch(`${await start()}/mcp`, { headers: { Authorization: "Bearer alice" } });

    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("is not mounted without a server factory", async () => {
    const res = await rpc(await start("", false), { Authorization: "Bearer alice" });

    expect(res.status).toBe(404);
  });
});
