import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EventStore } from "../../../../infrastructure/events/EventStore";
import type { EventSubscriptionManager } from "../../../../infrastructure/events/EventSubscriptionManager";
import type { GitHubWebhookHandler } from "../../../../infrastructure/events/GitHubWebhookHandler";
import { HttpServer } from "../../../../infrastructure/http/HttpServer";
import type { ILogger } from "../../../../infrastructure/logger/index";
import type { SecurityAuditLog } from "../../../../infrastructure/observability/SecurityAuditLog";

// The rate limiter and window are read from env at call time; pinning them to
// small values keeps the isRateLimited tests fast and exact regardless of
// what happens to be configured in the ambient environment.
const secrets = vi.hoisted(() => ({ values: new Map<string, string>() }));

vi.mock("../../../../env", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../../../../env");
  return {
    ...actual,
    HTTP_RATE_LIMIT: 5,
    HTTP_RATE_WINDOW_MS: 1000,
    // Ephemeral port so the bind-host test never collides with a real listener.
    HTTP_PORT: 0,
    getSecret: (name: string) => secrets.values.get(name),
  };
});

/** Minimal stand-in for `http.IncomingMessage`, covering only what HttpServer reads. */
interface MockRequest extends EventEmitter {
  headers: Record<string, string>;
  socket: { remoteAddress: string };
  destroy: () => void;
  pause: () => void;
  url: string;
  method: string;
}

/** Minimal stand-in for `http.ServerResponse`, capturing headers/status/body for assertions. */
interface MockResponse {
  headers: Record<string, string>;
  statusCode?: number;
  body?: string;
  setHeader: (name: string, value: string) => void;
  getHeader: (name: string) => string | undefined;
  writeHead: (status: number, headers?: Record<string, string>) => void;
  end: (chunk?: string) => void;
  write: (chunk: string) => void;
}

function createMockReq(
  headers: Record<string, string> = {},
  remoteAddress = "127.0.0.1"
): MockRequest {
  // EventEmitter is a genuine supertype of MockRequest, so this narrowing cast
  // is valid without an `unknown` indirection (same as `as HTMLInputElement`).
  const req = new EventEmitter() as MockRequest;
  req.headers = headers;
  req.socket = { remoteAddress };
  req.destroy = vi.fn();
  req.pause = vi.fn();
  req.url = "/webhooks/github";
  req.method = "POST";
  return req;
}

function createMockRes(): MockResponse {
  const headers: Record<string, string> = {};
  const res: MockResponse = {
    headers,
    setHeader: (name, value) => {
      headers[name] = value;
    },
    getHeader: (name) => headers[name],
    writeHead: (status, hdrs) => {
      res.statusCode = status;
      if (hdrs) Object.assign(headers, hdrs);
    },
    end: (chunk) => {
      if (chunk !== undefined) res.body = chunk;
    },
    write: () => {},
  };
  return res;
}

/** Mirrors the GitHubWebhookHandler surface HttpServer depends on. */
interface WebhookHandlerMock {
  validateSignature: (payload: string, signature: string) => Promise<boolean>;
  validateWebhookPayload: (eventType: string, payload: unknown) => boolean;
  createWebhookEvent: (
    eventType: string,
    payload: unknown,
    signature: string,
    delivery?: string
  ) => unknown;
  processWebhookEvent: (event: unknown) => Promise<{ success: boolean; events: unknown[] }>;
}

/** Mirrors the EventSubscriptionManager surface HttpServer depends on. */
interface SubscriptionManagerMock {
  on: (event: string, listener: (...args: unknown[]) => void) => void;
  subscribe: (subscription: unknown) => string;
  unsubscribe: (id: string) => boolean;
  notifySubscribers: (event: unknown) => Promise<void>;
  getStats: () => unknown;
}

/** Mirrors the EventStore surface HttpServer depends on. */
interface EventStoreMock {
  storeEvents: (events: unknown[]) => Promise<void>;
  getEventsFromTimestamp: (timestamp: string, limit?: number) => Promise<unknown[]>;
  getEventsPage: (query?: { limit?: number; cursor?: string }) => Promise<{
    events: unknown[];
    nextCursor?: string;
  }>;
  getEventsSince: (lastEventId: string, limit?: number) => Promise<unknown[]>;
  getStats: () => Promise<unknown>;
}

/** Mirrors the SecurityAuditLog surface HttpServer depends on. */
interface SecurityAuditLogMock {
  record: (event: unknown) => void;
  getCounters: () => Record<string, number>;
  getRecentEvents: (limit?: number) => unknown[];
  getEventsByType: (type: string, limit?: number) => unknown[];
  reset: () => void;
}

/** The private HTTP-handling surface under test, narrowed from the real instance. */
interface HttpServerInternals {
  setCORSHeaders(req: MockRequest, res: MockResponse): void;
  resolveAllowedOrigin(req: MockRequest): string | undefined;
  isRateLimited(ip: string): boolean;
  readRequestBody(req: MockRequest): Promise<Buffer>;
  setSecurityHeaders(res: MockResponse, pathname: string): void;
  handleRequest(req: MockRequest, res: MockResponse): Promise<void>;
  evictExpiredRateLimits(now?: number): void;
  rateLimitMap: Map<string, unknown>;
  server?: { address(): { address: string; port: number } | string | null };
}

// HttpServer's HTTP handling is intentionally private; these tests exercise
// it directly through a narrowed view of the same instance instead of driving
// a real http.Server per scenario. The real methods only ever touch the
// members MockRequest/MockResponse implement, so the cast is safe in practice
// even though it can't be expressed as a structural subtype.
function internals(server: HttpServer): HttpServerInternals {
  return server as unknown as HttpServerInternals;
}

describe("HttpServer", () => {
  let webhookHandler: WebhookHandlerMock;
  let subscriptionManager: SubscriptionManagerMock;
  let eventStore: EventStoreMock;
  let logger: ILogger;
  let securityLog: SecurityAuditLogMock;
  let server: HttpServer;

  beforeEach(() => {
    webhookHandler = {
      validateSignature: vi.fn(async () => true),
      validateWebhookPayload: vi.fn(() => true),
      createWebhookEvent: vi.fn(() => ({})),
      processWebhookEvent: vi.fn(async () => ({ success: true, events: [] })),
    };
    subscriptionManager = {
      on: vi.fn(),
      subscribe: vi.fn(() => "sub-id"),
      unsubscribe: vi.fn(() => true),
      notifySubscribers: vi.fn(async () => {}),
      getStats: vi.fn(() => ({})),
    };
    eventStore = {
      storeEvents: vi.fn(async () => {}),
      getEventsFromTimestamp: vi.fn(async () => []),
      getEventsPage: vi.fn(async () => ({ events: [] })),
      getEventsSince: vi.fn(async () => []),
      getStats: vi.fn(async () => ({})),
    };
    logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    securityLog = {
      record: vi.fn(),
      getCounters: vi.fn(() => ({})),
      getRecentEvents: vi.fn(() => []),
      getEventsByType: vi.fn(() => []),
      reset: vi.fn(),
    };

    // Test doubles implement only the public surface HttpServer calls; the
    // real collaborator classes carry private fields these object literals
    // structurally can't match, so the DI boundary needs an unchecked cast.
    server = new HttpServer(
      webhookHandler as unknown as GitHubWebhookHandler,
      subscriptionManager as unknown as EventSubscriptionManager,
      eventStore as unknown as EventStore,
      undefined,
      logger,
      securityLog as unknown as SecurityAuditLog
    );
  });

  describe("setCORSHeaders", () => {
    it("reflects an allowed origin and sets the CORS header set", () => {
      vi.spyOn(internals(server), "resolveAllowedOrigin").mockReturnValue("https://allowed.com");
      const req = createMockReq({ origin: "https://allowed.com" });
      const res = createMockRes();

      internals(server).setCORSHeaders(req, res);

      expect(res.headers["Access-Control-Allow-Origin"]).toBe("https://allowed.com");
      expect(res.headers["Access-Control-Allow-Methods"]).toBe("GET, POST, DELETE, OPTIONS");
      expect(res.headers.Vary).toBe("Origin");
      expect(securityLog.record).not.toHaveBeenCalled();
    });

    it("always allows the page's own origin, even with no allowlist, and logs nothing", () => {
      const req = createMockReq({ origin: "http://127.0.0.1:3901", host: "127.0.0.1:3901" });
      const res = createMockRes();

      internals(server).setCORSHeaders(req, res);

      expect(internals(server).resolveAllowedOrigin(req)).toBe("http://127.0.0.1:3901");
      expect(securityLog.record).not.toHaveBeenCalled();

      const foreign = createMockReq({ origin: "http://evil.example", host: "127.0.0.1:3901" });
      expect(internals(server).resolveAllowedOrigin(foreign)).toBeUndefined();
    });

    it("omits CORS headers and logs a security event for a disallowed origin", () => {
      vi.spyOn(internals(server), "resolveAllowedOrigin").mockReturnValue(undefined);
      const req = createMockReq({ origin: "https://evil.com" });
      const res = createMockRes();

      internals(server).setCORSHeaders(req, res);

      expect(res.headers["Access-Control-Allow-Origin"]).toBeUndefined();
      expect(securityLog.record).toHaveBeenCalledWith({
        type: "cors_origin_rejected",
        source: "127.0.0.1",
        details: { origin: "https://evil.com" },
        severity: "medium",
      });
    });

    it("reflects a wildcard origin when configured", () => {
      vi.spyOn(internals(server), "resolveAllowedOrigin").mockReturnValue("*");
      const req = createMockReq({ origin: "https://anything.example" });
      const res = createMockRes();

      internals(server).setCORSHeaders(req, res);

      expect(res.headers["Access-Control-Allow-Origin"]).toBe("*");
      expect(securityLog.record).not.toHaveBeenCalled();
    });
  });

  describe("isRateLimited", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("returns false while under the configured limit", () => {
      const ip = "10.0.0.1";
      // HTTP_RATE_LIMIT is mocked to 5; the limiter only trips once count
      // exceeds the limit, so the first 5 calls in a window must all pass.
      const results = Array.from({ length: 5 }, () => internals(server).isRateLimited(ip));
      expect(results).toEqual([false, false, false, false, false]);
    });

    it("returns true once the limit is exceeded", () => {
      const ip = "10.0.0.2";
      const results = Array.from({ length: 6 }, () => internals(server).isRateLimited(ip));
      expect(results).toEqual([false, false, false, false, false, true]);
    });

    it("resets the window after HTTP_RATE_WINDOW_MS elapses", () => {
      const ip = "10.0.0.3";
      for (let i = 0; i < 6; i++) {
        internals(server).isRateLimited(ip);
      }
      expect(internals(server).isRateLimited(ip)).toBe(true);

      vi.advanceTimersByTime(1001); // window mocked to 1000ms

      expect(internals(server).isRateLimited(ip)).toBe(false);
    });
  });

  describe("readRequestBody", () => {
    it("resolves the concatenated body when under the size limit", async () => {
      const req = createMockReq();
      const promise = internals(server).readRequestBody(req);

      req.emit("data", Buffer.from('{"hello":'));
      req.emit("data", Buffer.from('"world"}'));
      req.emit("end");

      await expect(promise).resolves.toEqual(Buffer.from('{"hello":"world"}'));
    });

    it("keeps a multibyte character split across chunks intact", async () => {
      const req = createMockReq();
      const promise = internals(server).readRequestBody(req);
      const bytes = Buffer.from("ok 🚀");

      req.emit("data", bytes.subarray(0, bytes.length - 2));
      req.emit("data", bytes.subarray(bytes.length - 2));
      req.emit("end");

      expect((await promise).toString("utf8")).toBe("ok 🚀");
    });

    it("rejects with a 413 without destroying the request, so the 413 can be sent, when the body exceeds 1MB", async () => {
      const req = createMockReq();
      const promise = internals(server).readRequestBody(req);

      const oversized = Buffer.alloc(1_048_577);
      req.emit("data", oversized);

      await expect(promise).rejects.toMatchObject({
        statusCode: 413,
        message: "Payload Too Large",
      });
      expect(req.destroy).not.toHaveBeenCalled();
    });
  });

  describe("setSecurityHeaders", () => {
    it("sets nosniff, deny-framing, disabled XSS-auditor and no-referrer headers", () => {
      const res = createMockRes();

      internals(server).setSecurityHeaders(res, "/webhooks/github");

      expect(res.headers["X-Content-Type-Options"]).toBe("nosniff");
      expect(res.headers["X-Frame-Options"]).toBe("DENY");
      expect(res.headers["X-XSS-Protection"]).toBe("0");
      expect(res.headers["Referrer-Policy"]).toBe("no-referrer");
      expect(res.headers["Cache-Control"]).toBe("no-store");
      expect(res.headers["Content-Security-Policy"]).toBeUndefined();
    });

    it("adds a CSP and leaves caching to the static handler on /ui paths", () => {
      const res = createMockRes();

      internals(server).setSecurityHeaders(res, "/ui/assets/app.js");

      expect(res.headers["Content-Security-Policy"]).toContain("script-src 'self'");
      expect(res.headers["Cache-Control"]).toBeUndefined();
    });
  });

  describe("POST /webhooks/github - content-type validation", () => {
    it("rejects a non-JSON content type with 415 and logs the security event", async () => {
      const req = createMockReq({ "content-type": "text/plain" });
      const res = createMockRes();

      await internals(server).handleRequest(req, res);

      expect(res.statusCode).toBe(415);
      expect(JSON.parse(res.body ?? "")).toEqual({
        error: "Unsupported Media Type: expected application/json",
      });
      expect(securityLog.record).toHaveBeenCalledWith({
        type: "content_type_invalid",
        source: "127.0.0.1",
        details: { contentType: "text/plain" },
        severity: "low",
      });
      expect(webhookHandler.validateSignature).not.toHaveBeenCalled();
    });
  });

  describe("POST /webhooks/github - idempotency", () => {
    async function deliver(delivery: string): Promise<MockResponse> {
      const req = createMockReq({
        "content-type": "application/json",
        "x-github-event": "push",
        "x-github-delivery": delivery,
      });
      const res = createMockRes();
      const promise = internals(server).handleRequest(req, res);
      req.emit("data", Buffer.from("{}"));
      req.emit("end");
      await promise;
      return res;
    }

    it("short-circuits a redelivered delivery ID as deduplicated, without validating the signature again", async () => {
      await deliver("delivery-abc");
      expect(webhookHandler.validateSignature).toHaveBeenCalledTimes(1);

      const res = await deliver("delivery-abc");

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body ?? "")).toEqual({ success: true, deduplicated: true });
      expect(webhookHandler.validateSignature).toHaveBeenCalledTimes(1);
    });

    it("processes a fresh delivery ID normally (not deduplicated)", async () => {
      const res = await deliver("delivery-new");

      expect(webhookHandler.validateSignature).toHaveBeenCalledTimes(1);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body ?? "")).toMatchObject({ success: true });
    });
  });

  describe("/events/* authentication", () => {
    const TOKEN = "s3cret-events-token";

    function eventsReq(path: string, headers: Record<string, string> = {}, method = "GET") {
      const req = createMockReq(headers);
      req.url = path;
      req.method = method;
      return req;
    }

    beforeEach(() => {
      secrets.values.clear();
    });

    afterEach(() => {
      secrets.values.clear();
    });

    it.each([
      ["/events/recent", "GET"],
      ["/events/stream", "GET"],
      ["/events/subscribe", "POST"],
      ["/events/subscribe/abc", "DELETE"],
      ["/events/replay/2025-01-01", "GET"],
    ])("fails closed with 503 on %s when no token is configured", async (path, method) => {
      const res = createMockRes();
      await internals(server).handleRequest(eventsReq(path, {}, method), res);
      expect(res.statusCode).toBe(503);
      expect(eventStore.getEventsPage).not.toHaveBeenCalled();
      expect(subscriptionManager.subscribe).not.toHaveBeenCalled();
    });

    it("rejects a missing bearer token with 401 and records it", async () => {
      secrets.values.set("EVENTS_AUTH_TOKEN", TOKEN);
      const res = createMockRes();
      await internals(server).handleRequest(eventsReq("/events/recent"), res);
      expect(res.statusCode).toBe(401);
      expect(res.headers["WWW-Authenticate"]).toBe('Bearer realm="github-project-manager-events"');
      expect(eventStore.getEventsPage).not.toHaveBeenCalled();
      expect(securityLog.record).toHaveBeenCalledWith(
        expect.objectContaining({ type: "unauthorized_access" })
      );
    });

    it("rejects a wrong bearer token with 401", async () => {
      secrets.values.set("EVENTS_AUTH_TOKEN", TOKEN);
      const res = createMockRes();
      await internals(server).handleRequest(
        eventsReq("/events/recent", { authorization: "Bearer nope" }),
        res
      );
      expect(res.statusCode).toBe(401);
    });

    it("accepts the configured bearer token", async () => {
      secrets.values.set("EVENTS_AUTH_TOKEN", TOKEN);
      const res = createMockRes();
      await internals(server).handleRequest(
        eventsReq("/events/recent?limit=3", { authorization: `Bearer ${TOKEN}` }),
        res
      );
      expect(res.statusCode).toBe(200);
      expect(eventStore.getEventsPage).toHaveBeenCalledWith(expect.objectContaining({ limit: 3 }));
    });

    it("leaves /health open without a token", async () => {
      const req = eventsReq("/health");
      const res = createMockRes();
      await internals(server).handleRequest(req, res);
      expect(res.statusCode).toBe(200);
    });

    it("allows unauthenticated access only with the explicit opt-out, and warns", async () => {
      const open = new HttpServer(
        webhookHandler as unknown as GitHubWebhookHandler,
        subscriptionManager as unknown as EventSubscriptionManager,
        eventStore as unknown as EventStore,
        { allowUnauthenticatedEvents: true },
        logger,
        securityLog as unknown as SecurityAuditLog
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("EVENTS_ALLOW_UNAUTHENTICATED")
      );
      const res = createMockRes();
      await internals(open).handleRequest(eventsReq("/events/recent"), res);
      expect(res.statusCode).toBe(200);
    });
  });

  describe("client IP resolution for rate limiting", () => {
    function limitedServer(trustedProxies?: string[]) {
      return new HttpServer(
        webhookHandler as unknown as GitHubWebhookHandler,
        subscriptionManager as unknown as EventSubscriptionManager,
        eventStore as unknown as EventStore,
        { trustedProxies },
        logger,
        securityLog as unknown as SecurityAuditLog
      );
    }

    async function hit(s: HttpServer, socketIp: string, xff: string, times: number) {
      let last: MockResponse | undefined;
      for (let i = 0; i < times; i++) {
        const req = createMockReq({ "x-forwarded-for": xff }, socketIp);
        req.url = "/nope";
        req.method = "GET";
        last = createMockRes();
        await internals(s).handleRequest(req, last);
      }
      return last?.statusCode;
    }

    it("ignores X-Forwarded-For when the peer is not a trusted proxy", async () => {
      const s = limitedServer([]);
      // Rotating the spoofed header must not dodge the limit (5 allowed per window).
      let status: number | undefined;
      for (let i = 0; i < 6; i++) {
        status = await hit(s, "9.9.9.9", `1.1.1.${i}`, 1);
      }
      expect(status).toBe(429);
    });

    it("keys on the forwarded client when the peer is a trusted proxy", async () => {
      const s = limitedServer(["10.0.0.1"]);
      for (let i = 0; i < 6; i++) {
        expect(await hit(s, "10.0.0.1", `2.2.2.${i}`, 1)).toBe(404);
      }
      // Same forwarded client repeatedly trips the limit.
      expect(await hit(s, "10.0.0.1", "3.3.3.3", 6)).toBe(429);
    });
  });

  describe("rate-limit eviction", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("drops expired windows and keeps live ones", () => {
      internals(server).isRateLimited("old");
      vi.advanceTimersByTime(1001); // window mocked to 1000ms
      internals(server).isRateLimited("fresh");

      internals(server).evictExpiredRateLimits();

      expect([...internals(server).rateLimitMap.keys()]).toEqual(["fresh"]);
    });

    it("sweeps on a timer while running and stops it on stop()", async () => {
      await server.start();
      try {
        internals(server).isRateLimited("old");
        vi.advanceTimersByTime(2001);
        expect(internals(server).rateLimitMap.size).toBe(0);
      } finally {
        await server.stop();
      }
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("bind host", () => {
    it("binds loopback by default", async () => {
      await server.start();
      try {
        const addr = internals(server).server?.address();
        expect(typeof addr === "object" && addr?.address).toBe("127.0.0.1");
        expect(server.getStatus().host).toBe("127.0.0.1");
      } finally {
        await server.stop();
      }
    });
  });
});
