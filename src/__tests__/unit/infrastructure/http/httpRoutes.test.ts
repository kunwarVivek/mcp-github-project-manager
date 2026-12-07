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
import { resolveRoute } from "../../../../infrastructure/http/routes/router";
import type { HttpRoute, HttpRouteContext } from "../../../../infrastructure/http/routes/types";
import type { ILogger } from "../../../../infrastructure/logger/index";
import type { SecurityAuditLog } from "../../../../infrastructure/observability/SecurityAuditLog";

/** Accepts exactly `Bearer good` (subject "agent-7"); everything else is a 401. */
class StubAuthenticator implements InboundAuthenticator {
  async authenticate(header: string | undefined): Promise<InboundAuthResult> {
    if (header === "Bearer good") return { ok: true, method: "shared-bearer", subject: "agent-7" };
    return { ok: false, status: 401, reason: "bad_token", error: "invalid_token" };
  }
}

const noopHandler = async (): Promise<void> => {};
const route = (overrides: Partial<HttpRoute>): HttpRoute => ({
  method: "GET",
  path: "/x",
  auth: "public",
  handle: noopHandler,
  ...overrides,
});

describe("resolveRoute", () => {
  it("picks the first route matching path and method, in registration order", () => {
    const first = route({ path: "/dup" });
    const second = route({ path: "/dup" });
    const resolved = resolveRoute([first, second], "GET", "/dup");
    expect(resolved).toEqual({ kind: "match", route: first });
  });

  it("matches exact strings, regexps and prefixes on whole path segments", () => {
    const routes = [
      route({ path: "/exact" }),
      route({ path: /^\/items\/\d+$/ }),
      route({ path: { prefix: "/ui" } }),
    ];
    const kind = (p: string) => resolveRoute(routes, "GET", p).kind;
    expect(kind("/exact")).toBe("match");
    expect(kind("/exact/more")).toBe("not-found");
    expect(kind("/items/42")).toBe("match");
    expect(kind("/items/abc")).toBe("not-found");
    expect(kind("/ui")).toBe("match");
    expect(kind("/ui/app.js")).toBe("match");
    expect(kind("/uix")).toBe("not-found");
  });

  it("answers 405 with the allowed methods when only other methods match the path", () => {
    const resolved = resolveRoute(
      [route({ path: "/r", method: "GET" }), route({ path: "/r", method: "POST" })],
      "DELETE",
      "/r"
    );
    expect(resolved).toMatchObject({ kind: "method-not-allowed", allow: ["GET", "POST"] });
  });

  it("serves HEAD from a GET route", () => {
    expect(resolveRoute([route({ path: "/r" })], "HEAD", "/r").kind).toBe("match");
  });

  it("is not-found for an unknown path", () => {
    expect(resolveRoute([route({ path: "/r" })], "GET", "/other")).toEqual({ kind: "not-found" });
  });
});

describe("HttpServer route dispatch", () => {
  const started: HttpServer[] = [];
  const logger: ILogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  beforeAll(() => {
    nock.enableNetConnect((host) => host.startsWith("127.0.0.1:") || host.startsWith("localhost:"));
  });
  afterAll(() => {
    nock.disableNetConnect();
  });
  afterEach(async () => {
    for (const s of started.splice(0)) await s.stop();
  });

  async function start(extraRoutes: HttpRoute[]): Promise<string> {
    const server = new HttpServer(
      {} as unknown as GitHubWebhookHandler,
      { on: vi.fn(), getStats: vi.fn(() => ({})) } as unknown as EventSubscriptionManager,
      { getStats: vi.fn(async () => ({})) } as unknown as EventStore,
      {
        port: 0,
        enableSSE: false,
        trustedProxies: [],
        allowedOrigins: "",
        credentialsConfigured: false,
        extraRoutes,
      },
      logger,
      { record: vi.fn() } as unknown as SecurityAuditLog,
      new StubAuthenticator()
    );
    await server.start();
    started.push(server);
    return `http://127.0.0.1:${server.getStatus().port}`;
  }

  it("requires inbound credentials on an inbound route and never runs the handler without them", async () => {
    const handle = vi.fn(async (_req, _res, ctx: HttpRouteContext) => {
      ctx.json(200, { subject: ctx.auth?.subject });
    });
    const url = await start([route({ path: "/secure", auth: "inbound", handle })]);

    const anonymous = await fetch(`${url}/secure`);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toContain("Bearer");
    const wrong = await fetch(`${url}/secure`, { headers: { Authorization: "Bearer bad" } });
    expect(wrong.status).toBe(401);
    expect(handle).not.toHaveBeenCalled();

    const ok = await fetch(`${url}/secure`, { headers: { Authorization: "Bearer good" } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ subject: "agent-7" });
  });

  it("serves a public route without credentials and without an auth context", async () => {
    const url = await start([
      route({
        path: "/open",
        handle: async (_req, _res, ctx) => ctx.json(200, { authenticated: ctx.auth !== undefined }),
      }),
    ]);
    const res = await fetch(`${url}/open`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ authenticated: false });
  });

  it("answers 404 for unknown paths and 405 with Allow for a known path and wrong method", async () => {
    const url = await start([]);
    const unknown = await fetch(`${url}/nope`);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "Not found" });

    const wrongMethod = await fetch(`${url}/health`, { method: "POST" });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("GET");
  });

  it("does not reveal inbound-only routes to anonymous callers (401, not 405)", async () => {
    const url = await start([route({ path: "/secure", auth: "inbound" })]);
    const res = await fetch(`${url}/secure`, { method: "DELETE" });
    expect(res.status).toBe(401);
    const authed = await fetch(`${url}/secure`, {
      method: "DELETE",
      headers: { Authorization: "Bearer good" },
    });
    expect(authed.status).toBe(405);
  });

  it("keeps unknown /events/* paths behind authentication", async () => {
    const url = await start([]);
    expect((await fetch(`${url}/events/unknown`)).status).toBe(401);
    const authed = await fetch(`${url}/events/unknown`, {
      headers: { Authorization: "Bearer good" },
    });
    expect(authed.status).toBe(404);
  });

  it("hands routes the parsed traceparent and drops a malformed one", async () => {
    const url = await start([
      route({
        path: "/trace",
        handle: async (_req, _res, ctx) => ctx.json(200, { traceId: ctx.trace?.traceId ?? null }),
      }),
    ]);
    const good = await fetch(`${url}/trace`, {
      headers: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
    });
    expect(await good.json()).toEqual({ traceId: "4bf92f3577b34da6a3ce929d0e0e4736" });
    const bad = await fetch(`${url}/trace`, { headers: { traceparent: "garbage" } });
    expect(await bad.json()).toEqual({ traceId: null });
  });

  it("turns a handler error carrying a statusCode into that status and others into a 500 JSON error", async () => {
    const url = await start([
      route({
        path: "/teapot",
        handle: async () => {
          throw Object.assign(new Error("short and stout"), { statusCode: 418 });
        },
      }),
      route({
        path: "/boom",
        handle: async () => {
          throw new Error("secret internals");
        },
      }),
    ]);
    expect((await fetch(`${url}/teapot`)).status).toBe(418);
    const boom = await fetch(`${url}/boom`);
    expect(boom.status).toBe(500);
    expect(await boom.json()).toEqual({ error: "Internal server error" });
  });
});
