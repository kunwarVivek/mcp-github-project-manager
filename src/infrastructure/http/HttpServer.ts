import * as http from "node:http";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  A2A_PUBLIC_URL,
  DASHBOARD_WRITE_SCOPE,
  EVENTS_ALLOW_UNAUTHENTICATED,
  getSecret,
  HTTP_ALLOWED_ORIGINS,
  HTTP_HOST,
  HTTP_PORT,
  HTTP_RATE_LIMIT,
  HTTP_RATE_WINDOW_MS,
  HTTP_TIMEOUT_MS,
  HTTP_TRUSTED_PROXIES,
  OAUTH_ISSUER,
  OAUTH_RESOURCE_URL,
  SSE_ENABLED,
} from "../../env";
import type { DashboardApi } from "../dashboard/DashboardApi";
import type { EventStore } from "../events/EventStore";
import type { EventSubscriptionManager } from "../events/EventSubscriptionManager";
import type { GitHubWebhookHandler } from "../events/GitHubWebhookHandler";
import { type ILogger, Logger } from "../logger/index";
import { parseTraceparent } from "../mcp/traceparent";
import { SecurityAuditLog } from "../observability/SecurityAuditLog";
import type { ToolPreset } from "../tools/compound/tool-presets";
import { createInboundAuthenticator } from "./auth/createInboundAuthenticator";
import {
  buildWwwAuthenticate,
  type InboundAuthAccepted,
  type InboundAuthenticator,
  type InboundAuthRejected,
  NO_AUTHENTICATOR_REASON,
} from "./auth/InboundAuthenticator";
import type { A2aConfig } from "./routes/a2a";
import type { AguiConfig } from "./routes/agui-hub";
import { DASHBOARD_UI_MOUNT as UI_PREFIX } from "./routes/dashboard-ui";
import { buildRoutes } from "./routes/index";
import { resolveRoute } from "./routes/router";
import { SseHub } from "./routes/sse-hub";
import type { HttpRoute, HttpRouteContext, HttpRouteDeps } from "./routes/types";

export type { SSEConnection } from "./routes/sse-hub";

/** CSP for the bundled UI: Vite emits external module scripts and CSS, so 'self' suffices. */
const UI_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join("; ");

/** Total time a client may take to deliver one request (headers + body). */
const MIN_REQUEST_TIMEOUT_MS = 30_000;

export interface HttpServerOptions {
  port: number;
  /** Interface to bind. Defaults to loopback; set 0.0.0.0 explicitly to expose externally. */
  host: string;
  enableSSE: boolean;
  timeout: number;
  /** Raw `HTTP_ALLOWED_ORIGINS` value. Defaults to the env setting. */
  allowedOrigins: string;
  /**
   * Whether inbound credentials (EVENTS_AUTH_TOKEN or OAUTH_ISSUER) are
   * configured. Defaults to the env settings. A wildcard CORS origin is
   * refused when true.
   */
  credentialsConfigured: boolean;
  /** Exact socket IPs of reverse proxies whose X-Forwarded-For is honored. */
  trustedProxies: string[];
  /**
   * Allow /events/* without credentials (trusted dev only). Applies only when no
   * `inboundAuth` is injected; an injected authenticator carries its own opt-out.
   */
  allowUnauthenticatedEvents: boolean;
  /** Builds a fresh MCP server per `POST /mcp` request; absent = remote MCP is not mounted. */
  mcpServerFactory?: (preset?: ToolPreset) => McpServer;
  /** Read model behind `/api/v1`; absent = the dashboard JSON API is not mounted. */
  dashboardApi?: DashboardApi;
  /** Scope an OAuth token needs for a dashboard write. Defaults to DASHBOARD_WRITE_SCOPE. */
  dashboardWriteScope: string;
  /** AG-UI dashboard stream (`POST /agui`); absent = the endpoint is not mounted. */
  agui?: AguiConfig;
  /** A2A v1 adapter (agent card + `POST /a2a`); absent = not mounted. */
  a2a?: A2aConfig;
  /** Feature routes appended after the built-in list in `routes/index.ts`. */
  extraRoutes: HttpRoute[];
  /**
   * How long `stop()` waits for open connections to finish after it stops listening and
   * ends the streams it knows about; connections still open then are destroyed.
   */
  shutdownGraceMs: number;
}

const DEFAULT_SHUTDOWN_GRACE_MS = 2000;

/** Responses of an exempt route that count against the caller's failure budget (415 wrong type, 400 missing event header / unparseable body, 401 bad signature). A signed delivery the route cannot use is a 200 skip and never counts. */
const FAILED_DELIVERY_STATUSES = new Set([400, 401, 415]);

/** True when `origin` names the host the request was sent to (same scheme-less authority). */
function isSameOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin || !host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

function hostnameOf(authority: string): string | undefined {
  try {
    return new URL(`http://${authority}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function hostnameOfUrl(url: string): string | undefined {
  try {
    return url ? new URL(url).hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The single HTTP listener. Owns what every route shares - security headers,
 * CORS, rate limiting, trusted-proxy client IP, inbound authentication, body
 * limit, traceparent, error JSON, 404/405 - and dispatches to the route list
 * built in `routes/index.ts`.
 */
export class HttpServer {
  private readonly logger: ILogger;
  private readonly options: HttpServerOptions;
  private readonly routes: HttpRoute[];
  private readonly sse: SseHub;

  private server?: http.Server;
  private isRunning = false;
  private boundPort?: number;
  private readonly rateLimitMap = new Map<string, { count: number; windowStart: number }>();
  private rateLimitSweepTimer?: NodeJS.Timeout;
  private static readonly MAX_RATE_LIMIT_ENTRIES = 10_000;
  private readonly securityLog: SecurityAuditLog;
  private readonly inboundAuth: InboundAuthenticator;
  private static readonly MAX_BODY_SIZE = 1_048_576; // 1 MB

  constructor(
    webhookHandler: GitHubWebhookHandler,
    subscriptionManager: EventSubscriptionManager,
    eventStore: EventStore,
    options?: Partial<HttpServerOptions>,
    logger?: ILogger,
    securityLog?: SecurityAuditLog,
    inboundAuth?: InboundAuthenticator
  ) {
    this.logger = logger ?? Logger.getInstance();
    this.securityLog = securityLog ?? new SecurityAuditLog(this.logger);
    this.options = {
      port: options?.port ?? HTTP_PORT,
      host: options?.host || HTTP_HOST,
      enableSSE: options?.enableSSE ?? SSE_ENABLED,
      timeout: options?.timeout || HTTP_TIMEOUT_MS,
      allowedOrigins: options?.allowedOrigins ?? HTTP_ALLOWED_ORIGINS,
      credentialsConfigured:
        options?.credentialsConfigured ?? Boolean(getSecret("EVENTS_AUTH_TOKEN") || OAUTH_ISSUER),
      trustedProxies:
        options?.trustedProxies ??
        HTTP_TRUSTED_PROXIES.split(",")
          .map((ip) => ip.trim())
          .filter(Boolean),
      allowUnauthenticatedEvents:
        options?.allowUnauthenticatedEvents ?? EVENTS_ALLOW_UNAUTHENTICATED,
      extraRoutes: options?.extraRoutes ?? [],
      shutdownGraceMs: options?.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS,
      mcpServerFactory: options?.mcpServerFactory,
      dashboardApi: options?.dashboardApi,
      dashboardWriteScope: options?.dashboardWriteScope ?? DASHBOARD_WRITE_SCOPE,
      agui: options?.agui,
      a2a: options?.a2a,
    };

    // Fail fast on misconfiguration that would silently weaken security.
    if (this.options.allowedOrigins.trim() === "*") {
      if (this.options.credentialsConfigured) {
        throw new Error(
          'HTTP_ALLOWED_ORIGINS="*" is not allowed while inbound authentication ' +
            "(EVENTS_AUTH_TOKEN or OAUTH_ISSUER) is configured: a wildcard origin combined " +
            "with credentials lets any website call the authenticated API. " +
            "List the exact origins instead (comma-separated)."
        );
      }
      this.logger.warn(
        'HTTP_ALLOWED_ORIGINS="*" allows every website to call this server from a browser. ' +
          "Acceptable only for trusted local/dev use; list exact origins in production."
      );
    }

    this.inboundAuth =
      inboundAuth ??
      createInboundAuthenticator(
        {
          sharedToken: () => getSecret("EVENTS_AUTH_TOKEN"),
          allowUnauthenticated: this.options.allowUnauthenticatedEvents,
        },
        this.logger
      );

    this.sse = new SseHub(this.logger);
    const deps: HttpRouteDeps = {
      webhookHandler,
      subscriptionManager,
      eventStore,
      inboundAuth: this.inboundAuth,
      sse: this.sse,
      enableSSE: this.options.enableSSE,
      logger: this.logger,
      securityLog: this.securityLog,
      mcpServerFactory: this.options.mcpServerFactory,
      dashboardApi: this.options.dashboardApi,
      dashboardWriteScope: this.options.dashboardWriteScope,
      agui: this.options.agui,
      a2a: this.options.a2a,
      getServerStatus: () => this.getStatus(),
    };
    this.routes = [...buildRoutes(deps), ...this.options.extraRoutes];

    subscriptionManager.on("sseEvent", ({ subscriptions, event }) => {
      this.sse.broadcast(subscriptions, event);
    });
  }

  async start(): Promise<void> {
    if (this.isRunning) {
      throw new Error("HTTP server is already running");
    }

    return new Promise((resolve, reject) => {
      this.server = http.createServer(
        // Node only checks header/request deadlines on this interval (default 30 s).
        { connectionsCheckingInterval: Math.min(this.options.timeout, 1000) },
        (req, res) => {
          this.handleRequest(req, res).catch((error) => {
            this.logger.error("Error handling request:", error);
            this.sendErrorResponse(res, 500, "Internal server error");
          });
        }
      );

      // HTTP_TIMEOUT_MS bounds how long a client may take to send its request headers
      // (slowloris). It must NOT be a socket inactivity timeout (`server.setTimeout`): that
      // destroys a socket whose handler is still computing a response (insights take several
      // seconds), which the client sees as `fetch failed`. Handler time is therefore unbounded
      // here; the body gets a longer total deadline; idle keep-alive sockets keep Node's
      // `keepAliveTimeout` (5 s), which undici honours via the `Keep-Alive` hint.
      this.server.setTimeout(0);
      this.server.headersTimeout = this.options.timeout;
      this.server.requestTimeout = Math.max(this.options.timeout, MIN_REQUEST_TIMEOUT_MS);

      this.server.listen(this.options.port, this.options.host, () => {
        const address = this.server?.address();
        this.boundPort = typeof address === "object" && address ? address.port : this.options.port;
        this.isRunning = true;
        this.startRateLimitSweep();
        this.logger.info(`HTTP server started on ${this.options.host}:${this.boundPort}`);
        resolve();
      });

      this.server.on("error", (error) => {
        this.logger.error("HTTP server error:", error);
        reject(error);
      });
    });
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!this.isRunning || !server) {
      return;
    }

    this.stopRateLimitSweep();
    this.rateLimitMap.clear();

    // Stop listening first so nothing new arrives while open work is wound down.
    const closed = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    server.closeIdleConnections();
    this.sse.closeAll();
    for (const route of this.routes) {
      try {
        await route.onStop?.();
      } catch (error) {
        this.logger.error("Error stopping HTTP route:", error);
      }
    }

    // Requests still running (a slow /mcp call, a stream that ignored its stop) get the
    // grace period, then their sockets are destroyed: shutdown must not hang on a client.
    let graceTimer: NodeJS.Timeout | undefined;
    const graceExpired = new Promise<"expired">((resolve) => {
      graceTimer = setTimeout(() => resolve("expired"), this.options.shutdownGraceMs);
    });
    // A response that just ended leaves its keep-alive socket idle: close those as they appear.
    const idleSweep = setInterval(() => server.closeIdleConnections(), 25);
    if ((await Promise.race([closed.then(() => "closed" as const), graceExpired])) === "expired") {
      this.logger.warn("HTTP connections still open after the grace period; closing them");
      server.closeAllConnections();
      await closed;
    }
    clearInterval(idleSweep);
    clearTimeout(graceTimer);
    this.isRunning = false;
    this.logger.info("HTTP server stopped");
  }

  getStatus(): { running: boolean; host: string; port: number; connections: number } {
    return {
      running: this.isRunning,
      port: this.boundPort ?? this.options.port,
      host: this.options.host,
      connections: this.sse.size,
    };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", "http://localhost");
    const pathname = url.pathname;
    const method = req.method || "GET";

    this.setSecurityHeaders(res, pathname);
    this.setCORSHeaders(req, res);

    // Handle preflight requests
    if (method === "OPTIONS") {
      res.writeHead(200);
      res.end();
      return;
    }

    const clientIp = this.resolveClientIp(req);
    const resolution = resolveRoute(this.routes, method, pathname);
    const exempt = resolution.kind === "match" && resolution.route.rateLimit === "none";
    // An exempt route authenticates every request itself, so only its failures are counted;
    // an address over the failure budget is refused before any HMAC work is spent on it.
    if (exempt ? this.overFailureBudget(clientIp) : this.isRateLimited(clientIp)) {
      this.securityLog.record({
        type: "rate_limit_exceeded",
        source: clientIp,
        details: { path: pathname, method },
        severity: "medium",
      });
      this.sendErrorResponse(res, 429, "Too Many Requests");
      return;
    }

    try {
      // 404/405 on a path that only authenticated routes serve is answered after
      // authentication, so an anonymous caller cannot enumerate protected routes.
      const guarded =
        resolution.kind === "match"
          ? resolution.route.auth === "inbound"
          : resolution.kind === "method-not-allowed" &&
            resolution.routes.every((r) => r.auth === "inbound");

      let accepted: InboundAuthAccepted | undefined;
      if (guarded) {
        accepted = await this.authorize(req, res, clientIp, pathname);
        if (!accepted) return;
      }

      if (resolution.kind === "not-found") {
        this.sendErrorResponse(res, 404, "Not found");
        return;
      }
      if (resolution.kind === "method-not-allowed") {
        res.setHeader("Allow", resolution.allow.join(", "));
        this.sendErrorResponse(res, 405, "Method Not Allowed");
        return;
      }

      const ctx: HttpRouteContext = {
        url,
        pathname,
        query: url.searchParams,
        clientIp,
        trace: parseTraceparent(req.headers.traceparent),
        auth: accepted,
        allowedOrigin: this.resolveAllowedOrigin(req),
        readBody: async () => (await this.readRequestBody(req)).toString("utf8"),
        readRawBody: () => this.readRequestBody(req),
        keepOpen: () => req.socket.setTimeout(0),
        json: (status, data) => this.sendJSONResponse(res, status, data),
        error: (status, message) => this.sendErrorResponse(res, status, message),
      };
      await resolution.route.handle(req, res, ctx);
      if (exempt && FAILED_DELIVERY_STATUSES.has(res.statusCode)) this.recordFailure(clientIp);
    } catch (error: unknown) {
      const statusCode =
        error instanceof Error &&
        "statusCode" in error &&
        typeof (error as Record<string, unknown>).statusCode === "number"
          ? ((error as Record<string, unknown>).statusCode as number)
          : 500;
      if (exempt && statusCode >= 400 && statusCode < 500) this.recordFailure(clientIp);
      if (statusCode === 413) {
        this.securityLog.record({
          type: "payload_too_large",
          source: clientIp,
          details: { path: pathname, method },
          severity: "medium",
        });
      }
      const message = statusCode === 413 ? "Payload Too Large" : "Internal server error";
      this.logger.error(`Error handling ${method} ${pathname}:`, error);
      if (res.headersSent) {
        res.end();
      } else {
        // The rest of an oversized body is unread: answer, then drop the connection.
        if (statusCode === 413) res.setHeader("Connection", "close");
        this.sendErrorResponse(res, statusCode, message);
      }
    }
  }

  /**
   * Authenticate a request to an inbound route. On failure, writes the
   * RFC 6750 / RFC 9728 challenge response and returns undefined. Only reason
   * codes are logged - never the presented credential.
   */
  private async authorize(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    clientIp: string,
    pathname: string
  ): Promise<InboundAuthAccepted | undefined> {
    const result = await this.inboundAuth.authenticate(req.headers.authorization);
    if (result.ok) {
      return result;
    }
    this.securityLog.record({
      type: "unauthorized_access",
      source: clientIp,
      details: {
        path: pathname,
        method: req.method,
        reason: result.reason,
      },
      severity: result.error === "invalid_token" ? "high" : "medium",
    });
    this.sendAuthRejection(res, result);
    return undefined;
  }

  private sendAuthRejection(res: http.ServerResponse, rejection: InboundAuthRejected): void {
    if (rejection.status === 503 && rejection.reason === NO_AUTHENTICATOR_REASON) {
      // Nothing is configured to authenticate against: the API is disabled, not
      // the caller unauthorized, so there is no Bearer challenge to offer.
      this.sendErrorResponse(
        res,
        503,
        "API disabled: no inbound authentication is configured (set EVENTS_AUTH_TOKEN or OAUTH_ISSUER)"
      );
      return;
    }
    const challenge = buildWwwAuthenticate(rejection, this.inboundAuth.protectedResource?.url);
    res.setHeader("WWW-Authenticate", challenge);
    res.setHeader("Cache-Control", "no-store");
    const message: Record<InboundAuthRejected["status"], string> = {
      400: "Bad Request",
      401: "Unauthorized",
      403: "Forbidden",
      503: "Authorization server keys unavailable",
    };
    this.sendErrorResponse(res, rejection.status, message[rejection.status]);
  }

  /** The request body as the exact bytes received; a multibyte character split across chunks stays intact. */
  private async readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const tooLarge = (): void => {
        req.removeAllListeners("data");
        req.pause();
        reject(Object.assign(new Error("Payload Too Large"), { statusCode: 413 }));
      };
      if (Number(req.headers["content-length"]) > HttpServer.MAX_BODY_SIZE) {
        tooLarge();
        return;
      }
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > HttpServer.MAX_BODY_SIZE) {
          tooLarge();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }

  private setCORSHeaders(req: http.IncomingMessage, res: http.ServerResponse): void {
    const allowedOrigin = this.resolveAllowedOrigin(req);
    if (allowedOrigin) {
      res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, Accept, MCP-Protocol-Version, X-Hub-Signature-256, X-GitHub-Event, X-GitHub-Delivery"
      );
      res.setHeader("Vary", "Origin");
    } else if (req.headers.origin) {
      this.securityLog.record({
        type: "cors_origin_rejected",
        source: this.resolveClientIp(req),
        details: { origin: req.headers.origin },
        severity: "medium",
      });
    }
  }

  /** True when `host` (the request's Host header) is loopback, the bind host, or a configured public URL. */
  private answersToHost(host: string | undefined): boolean {
    const name = host ? hostnameOf(host) : undefined;
    if (!name) return false;
    return (
      LOOPBACK_HOSTNAMES.has(name) ||
      name === hostnameOf(this.options.host) ||
      name === hostnameOfUrl(A2A_PUBLIC_URL) ||
      name === hostnameOfUrl(OAUTH_RESOURCE_URL)
    );
  }

  /**
   * Resolve the allowed origin from request against the allowlist.
   * Returns the reflected origin, '*', or undefined (no CORS headers).
   */
  private resolveAllowedOrigin(req: http.IncomingMessage): string | undefined {
    // The page's own origin is never cross-origin: the bundled /ui (and any same-origin
    // fetch a browser tags with Origin) must work with no allowlist configured.
    // Only for a Host this server answers to: a DNS-rebound page sends Origin and Host both
    // naming the attacker's domain, so "same as Host" alone proves nothing.
    if (
      isSameOrigin(req.headers.origin, req.headers.host) &&
      this.answersToHost(req.headers.host)
    ) {
      return req.headers.origin;
    }
    const cfg = this.options.allowedOrigins.trim();
    if (!cfg) return undefined; // empty = reject cross-origin
    if (cfg === "*") return "*";
    const allowed = cfg
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean);
    const origin = req.headers.origin;
    if (origin && allowed.includes(origin)) return origin;
    return undefined;
  }

  /**
   * The one place response hardening headers are set. Every response is nosniff, unframed and
   * referrer-less. The bundled UI (`/ui`) also gets a CSP and its own caching (static-files);
   * everything else is API/JSON and defaults to `no-store` (a route may override, e.g. the
   * public agent card).
   */
  private setSecurityHeaders(res: http.ServerResponse, pathname: string): void {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-XSS-Protection", "0");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (pathname === UI_PREFIX || pathname.startsWith(`${UI_PREFIX}/`)) {
      res.setHeader("Content-Security-Policy", UI_CONTENT_SECURITY_POLICY);
    } else {
      res.setHeader("Cache-Control", "no-store");
    }
  }

  /**
   * Resolve the client address used for rate limiting. The socket address is
   * authoritative; X-Forwarded-For is honored only when the socket peer is a
   * configured trusted proxy, and then the right-most entry that is not itself a
   * trusted proxy is used (left-most entries are client-controlled).
   */
  private resolveClientIp(req: http.IncomingMessage): string {
    const socketIp = req.socket.remoteAddress || "unknown";
    const trusted = this.options.trustedProxies;
    if (!trusted.includes(socketIp)) return socketIp;
    const forwarded = req.headers["x-forwarded-for"];
    const header = Array.isArray(forwarded) ? forwarded.join(",") : forwarded;
    if (!header) return socketIp;
    const hops = header
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i--) {
      if (!trusted.includes(hops[i])) return hops[i];
    }
    return socketIp;
  }

  /**
   * Fixed-window per-IP rate limiter. Expired windows are evicted by a periodic
   * sweep while running, and the map is hard-capped so spoofed keys cannot grow it
   * without bound.
   */
  private isRateLimited(ip: string): boolean {
    const now = Date.now();
    const limit = HTTP_RATE_LIMIT;
    const window = HTTP_RATE_WINDOW_MS;
    const entry = this.rateLimitMap.get(ip);
    if (!entry || now - entry.windowStart >= window) {
      if (!entry && this.rateLimitMap.size >= HttpServer.MAX_RATE_LIMIT_ENTRIES) {
        this.evictExpiredRateLimits(now);
        if (this.rateLimitMap.size >= HttpServer.MAX_RATE_LIMIT_ENTRIES) {
          const oldest = this.rateLimitMap.keys().next().value;
          if (oldest !== undefined) this.rateLimitMap.delete(oldest);
        }
      }
      this.rateLimitMap.set(ip, { count: 1, windowStart: now });
      return false;
    }
    entry.count++;
    return entry.count > limit;
  }

  private static failureKey(ip: string): string {
    return `failed:${ip}`;
  }

  private recordFailure(ip: string): void {
    this.isRateLimited(HttpServer.failureKey(ip));
  }

  /** True once `ip` has used up its failure budget (HTTP_RATE_LIMIT failures per window). */
  private overFailureBudget(ip: string): boolean {
    const entry = this.rateLimitMap.get(HttpServer.failureKey(ip));
    return (
      entry !== undefined &&
      Date.now() - entry.windowStart < HTTP_RATE_WINDOW_MS &&
      entry.count >= HTTP_RATE_LIMIT
    );
  }

  /** Drop every rate-limit window that has already expired. */
  private evictExpiredRateLimits(now = Date.now()): void {
    for (const [ip, entry] of this.rateLimitMap) {
      if (now - entry.windowStart >= HTTP_RATE_WINDOW_MS) {
        this.rateLimitMap.delete(ip);
      }
    }
  }

  private startRateLimitSweep(): void {
    this.stopRateLimitSweep();
    this.rateLimitSweepTimer = setInterval(
      () => this.evictExpiredRateLimits(),
      HTTP_RATE_WINDOW_MS
    );
    this.rateLimitSweepTimer.unref();
  }

  private stopRateLimitSweep(): void {
    if (this.rateLimitSweepTimer) {
      clearInterval(this.rateLimitSweepTimer);
      this.rateLimitSweepTimer = undefined;
    }
  }

  private sendJSONResponse(res: http.ServerResponse, statusCode: number, data: unknown): void {
    res.writeHead(statusCode, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  }

  private sendErrorResponse(res: http.ServerResponse, statusCode: number, message: string): void {
    res.writeHead(statusCode, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: message }));
  }

  getSecurityLog(): SecurityAuditLog {
    return this.securityLog;
  }
}
