import * as net from "node:net";
import nock from "nock";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { EventStore } from "../../../../infrastructure/events/EventStore";
import type { EventSubscriptionManager } from "../../../../infrastructure/events/EventSubscriptionManager";
import type { GitHubWebhookHandler } from "../../../../infrastructure/events/GitHubWebhookHandler";
import type {
  InboundAuthenticator,
  InboundAuthResult,
} from "../../../../infrastructure/http/auth/InboundAuthenticator";
import { HttpServer } from "../../../../infrastructure/http/HttpServer";
import type { HttpRoute } from "../../../../infrastructure/http/routes/types";
import type { SecurityAuditLog } from "../../../../infrastructure/observability/SecurityAuditLog";

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

class TokenAuthenticator implements InboundAuthenticator {
  async authenticate(header: string | undefined): Promise<InboundAuthResult> {
    if (header === "Bearer good") return { ok: true, method: "shared-bearer", subject: "t" };
    return { ok: false, status: 401, error: "invalid_token", reason: "bad_token" };
  }
}

const SOCKET_TIMEOUT_MS = 250;
const HANDLER_MS = 900;

const slow: HttpRoute = {
  method: "GET",
  path: "/slow",
  auth: "inbound",
  async handle(_req, _res, ctx) {
    // Computes for several socket timeouts without writing, like an insight computation.
    await new Promise((r) => setTimeout(r, HANDLER_MS));
    ctx.json(200, { ok: true });
  },
};

const fast: HttpRoute = {
  method: "GET",
  path: "/fast",
  auth: "inbound",
  async handle(_req, _res, ctx) {
    ctx.json(200, { ok: true });
  },
};

// Real sockets and real clocks on purpose: the behaviour under test is the platform's socket timeout.
describe("HttpServer socket timeout", () => {
  const servers: HttpServer[] = [];
  // The global nock setup patches sockets; these tests need the platform's real ones.
  beforeAll(() => {
    nock.restore();
  });
  afterAll(() => nock.activate());
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.stop()));
  });

  async function start(): Promise<{ url: string; port: number }> {
    const server = new HttpServer(
      {} as unknown as GitHubWebhookHandler,
      { on: vi.fn(), getStats: vi.fn(() => ({})) } as unknown as EventSubscriptionManager,
      {} as unknown as EventStore,
      {
        port: 0,
        enableSSE: false,
        trustedProxies: [],
        allowedOrigins: "",
        credentialsConfigured: false,
        timeout: SOCKET_TIMEOUT_MS,
        extraRoutes: [slow, fast],
      },
      logger,
      { record: vi.fn() } as unknown as SecurityAuditLog,
      new TokenAuthenticator()
    );
    await server.start();
    servers.push(server);
    const port = server.getStatus().port;
    return { url: `http://127.0.0.1:${port}`, port };
  }

  it("answers a handler that works longer than the socket timeout instead of resetting it", async () => {
    const { url } = await start();
    const res = await fetch(`${url}/slow`, { headers: { Authorization: "Bearer good" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("serves a valid request on the connection that just carried a 401", async () => {
    const { url } = await start();
    const bad = await fetch(`${url}/fast`, { headers: { Authorization: "Bearer bad" } });
    expect(bad.status).toBe(401);
    await bad.arrayBuffer();
    const good = await fetch(`${url}/fast`, { headers: { Authorization: "Bearer good" } });
    expect(good.status).toBe(200);
  });

  it("still drops a client that never finishes its request headers (slowloris)", async () => {
    const { port } = await start();
    const closedAfter = await new Promise<number>((resolve, reject) => {
      const started = Date.now();
      const socket = net.connect(port, "127.0.0.1", () => {
        socket.write("GET /slow HTTP/1.1\r\nHost: x\r\n");
      });
      socket.on("close", () => resolve(Date.now() - started));
      socket.on("error", () => {});
      socket.resume(); // an unread socket never observes the server closing it
      setTimeout(() => {
        socket.destroy();
        reject(new Error("socket was not dropped"));
      }, 5000);
    });
    expect(closedAfter).toBeLessThan(4000);
  });
});
