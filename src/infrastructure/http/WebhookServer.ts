import * as http from "node:http";
import {
  EVENTS_ALLOW_UNAUTHENTICATED,
  getSecret,
  OAUTH_ISSUER,
  SSE_ENABLED,
  WEBHOOK_ALLOWED_ORIGINS,
  WEBHOOK_HOST,
  WEBHOOK_PORT,
  WEBHOOK_RATE_LIMIT,
  WEBHOOK_RATE_WINDOW_MS,
  WEBHOOK_TIMEOUT_MS,
  WEBHOOK_TRUSTED_PROXIES,
} from "../../env";
import { toCloudEvent } from "../events/EventEnvelope";
import { type EventStore, InvalidEventCursorError } from "../events/EventStore";
import type {
  EventSubscription,
  EventSubscriptionManager,
} from "../events/EventSubscriptionManager";
import type { GitHubWebhookHandler, ResourceEvent } from "../events/GitHubWebhookHandler";
import { type ILogger, Logger } from "../logger/index";
import { SecurityAuditLog } from "../observability/SecurityAuditLog";
import { createInboundAuthenticator } from "./auth/createInboundAuthenticator";
import {
  buildWwwAuthenticate,
  type InboundAuthenticator,
  type InboundAuthRejected,
  NO_AUTHENTICATOR_REASON,
} from "./auth/InboundAuthenticator";

export interface SSEConnection {
  id: string;
  response: http.ServerResponse;
  subscriptionId?: string;
  lastEventId?: string;
  clientId: string;
  createdAt: string;
}

export interface WebhookServerOptions {
  port: number;
  /** Interface to bind. Defaults to loopback; set 0.0.0.0 explicitly to expose externally. */
  host: string;
  enableSSE: boolean;
  timeout: number;
  /** Raw `WEBHOOK_ALLOWED_ORIGINS` value. Defaults to the env setting. */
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
}

export class WebhookServer {
  private readonly logger: ILogger;
  private readonly options: WebhookServerOptions;
  private readonly webhookHandler: GitHubWebhookHandler;
  private readonly subscriptionManager: EventSubscriptionManager;
  private readonly eventStore: EventStore;

  private server?: http.Server;
  private sseConnections = new Map<string, SSEConnection>();
  private isRunning = false;
  private boundPort?: number;
  private readonly rateLimitMap = new Map<string, { count: number; windowStart: number }>();
  private rateLimitSweepTimer?: NodeJS.Timeout;
  private static readonly MAX_RATE_LIMIT_ENTRIES = 10_000;
  private readonly securityLog: SecurityAuditLog;
  private readonly inboundAuth: InboundAuthenticator;
  private readonly processedDeliveries = new Set<string>();
  private readonly processedDeliveriesOrder: string[] = [];
  private static readonly MAX_DELIVERY_CACHE = 10_000;
  private static readonly MAX_WEBHOOK_BODY_SIZE = 1_048_576; // 1 MB
  private static readonly MAX_TIMER_MS = 2 ** 31 - 1; // setTimeout's delay ceiling

  constructor(
    webhookHandler: GitHubWebhookHandler,
    subscriptionManager: EventSubscriptionManager,
    eventStore: EventStore,
    options?: Partial<WebhookServerOptions>,
    logger?: ILogger,
    securityLog?: SecurityAuditLog,
    inboundAuth?: InboundAuthenticator
  ) {
    this.logger = logger ?? Logger.getInstance();
    this.securityLog = securityLog ?? new SecurityAuditLog(this.logger);
    this.options = {
      port: options?.port ?? WEBHOOK_PORT,
      host: options?.host || WEBHOOK_HOST,
      enableSSE: options?.enableSSE ?? SSE_ENABLED,
      timeout: options?.timeout || WEBHOOK_TIMEOUT_MS,
      allowedOrigins: options?.allowedOrigins ?? WEBHOOK_ALLOWED_ORIGINS,
      credentialsConfigured:
        options?.credentialsConfigured ?? Boolean(getSecret("EVENTS_AUTH_TOKEN") || OAUTH_ISSUER),
      trustedProxies:
        options?.trustedProxies ??
        WEBHOOK_TRUSTED_PROXIES.split(",")
          .map((ip) => ip.trim())
          .filter(Boolean),
      allowUnauthenticatedEvents:
        options?.allowUnauthenticatedEvents ?? EVENTS_ALLOW_UNAUTHENTICATED,
    };

    // Fail fast on misconfiguration that would silently weaken security.
    if (this.options.allowedOrigins.trim() === "*") {
      if (this.options.credentialsConfigured) {
        throw new Error(
          'WEBHOOK_ALLOWED_ORIGINS="*" is not allowed while inbound authentication ' +
            "(EVENTS_AUTH_TOKEN or OAUTH_ISSUER) is configured: a wildcard origin combined " +
            "with credentials lets any website call the authenticated API. " +
            "List the exact origins instead (comma-separated)."
        );
      }
      this.logger.warn(
        'WEBHOOK_ALLOWED_ORIGINS="*" allows every website to call this server from a browser. ' +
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

    this.webhookHandler = webhookHandler;
    this.subscriptionManager = subscriptionManager;
    this.eventStore = eventStore;

    this.setupEventListeners();
  }

  /**
   * Start the webhook server
   */
  async start(): Promise<void> {
    if (this.isRunning) {
      throw new Error("Webhook server is already running");
    }

    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        this.handleRequest(req, res).catch((error) => {
          this.logger.error("Error handling request:", error);
          this.sendErrorResponse(res, 500, "Internal server error");
        });
      });

      this.server.setTimeout(this.options.timeout);

      this.server.listen(this.options.port, this.options.host, () => {
        const address = this.server?.address();
        this.boundPort = typeof address === "object" && address ? address.port : this.options.port;
        this.isRunning = true;
        this.startRateLimitSweep();
        this.logger.info(`Webhook server started on ${this.options.host}:${this.boundPort}`);
        resolve();
      });

      this.server.on("error", (error) => {
        this.logger.error("Webhook server error:", error);
        reject(error);
      });
    });
  }

  /**
   * Stop the webhook server
   */
  async stop(): Promise<void> {
    const server = this.server;
    if (!this.isRunning || !server) {
      return;
    }

    return new Promise((resolve) => {
      this.stopRateLimitSweep();
      this.rateLimitMap.clear();
      // Close all SSE connections
      for (const connection of this.sseConnections.values()) {
        connection.response.end();
      }
      this.sseConnections.clear();

      server.close(() => {
        this.isRunning = false;
        this.logger.info("Webhook server stopped");
        resolve();
      });
    });
  }

  /**
   * Get server status
   */
  getStatus(): { running: boolean; host: string; port: number; connections: number } {
    return {
      running: this.isRunning,
      port: this.boundPort ?? this.options.port,
      host: this.options.host,
      connections: this.sseConnections.size,
    };
  }

  /**
   * Handle incoming HTTP requests
   */
  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const parsedUrl = new URL(req.url || "/", "http://localhost");
    const pathname = parsedUrl.pathname;
    const method = req.method || "GET";

    // Security headers on every response
    this.setSecurityHeaders(res);

    // CORS headers
    this.setCORSHeaders(req, res);

    // Handle preflight requests
    if (method === "OPTIONS") {
      res.writeHead(200);
      res.end();
      return;
    }

    // Rate limiting
    const clientIp = this.resolveClientIp(req);
    if (this.isRateLimited(clientIp)) {
      this.securityLog.record({
        type: "rate_limit_exceeded",
        source: clientIp,
        details: { path: pathname, method },
        severity: "medium",
      });
      this.sendErrorResponse(res, 429, "Too Many Requests");
      return;
    }

    // RFC 9728 Protected Resource Metadata: public by design, it only tells
    // clients which authorization server to use.
    const protectedResource = this.inboundAuth.protectedResource;
    if (protectedResource && method === "GET" && pathname === protectedResource.path) {
      this.sendJSONResponse(res, 200, protectedResource.metadata);
      return;
    }

    // Everything under /events/ requires authentication. /webhooks/github is
    // authenticated by its HMAC signature and /health is handled below.
    let credentialExpiresAt: number | null = null;
    if (pathname.startsWith("/events/")) {
      const accepted = await this.authorize(req, res, clientIp, pathname);
      if (!accepted) {
        return;
      }
      credentialExpiresAt = accepted.expiresAt;
    }

    try {
      switch (true) {
        case pathname === "/webhooks/github" && method === "POST":
          await this.handleGitHubWebhook(req, res);
          break;
        case pathname === "/events/stream" && method === "GET":
          await this.handleSSEConnection(req, res, credentialExpiresAt);
          break;
        case pathname === "/events/subscribe" && method === "POST":
          await this.handleCreateSubscription(req, res);
          break;
        case pathname.startsWith("/events/subscribe/") && method === "DELETE":
          await this.handleDeleteSubscription(req, res, pathname);
          break;
        case pathname.startsWith("/events/replay/") && method === "GET":
          await this.handleEventReplay(req, res, pathname);
          break;
        case pathname === "/events/recent" && method === "GET":
          await this.handleRecentEvents(req, res, parsedUrl.searchParams);
          break;
        case pathname === "/health" && method === "GET":
          await this.handleHealthCheck(req, res);
          break;
        default:
          this.sendErrorResponse(res, 404, "Not found");
      }
    } catch (error: unknown) {
      const statusCode =
        error instanceof Error &&
        "statusCode" in error &&
        typeof (error as Record<string, unknown>).statusCode === "number"
          ? ((error as Record<string, unknown>).statusCode as number)
          : 500;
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
      this.sendErrorResponse(res, statusCode, message);
    }
  }

  /**
   * Handle GitHub webhook
   */
  private async handleGitHubWebhook(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    // Content-Type validation
    const contentType = req.headers["content-type"] || "";
    if (!contentType.startsWith("application/json")) {
      this.securityLog.record({
        type: "content_type_invalid",
        source: this.resolveClientIp(req),
        details: { contentType },
        severity: "low",
      });
      this.sendErrorResponse(res, 415, "Unsupported Media Type: expected application/json");
      return;
    }

    const body = await this.readRequestBody(req);
    const signature = req.headers["x-hub-signature-256"] as string;
    const eventType = req.headers["x-github-event"] as string;
    const delivery = req.headers["x-github-delivery"] as string;

    if (!eventType) {
      this.sendErrorResponse(res, 400, "Missing X-GitHub-Event header");
      return;
    }

    // Idempotency: deduplicate by delivery ID
    if (delivery && this.processedDeliveries.has(delivery)) {
      this.sendJSONResponse(res, 200, { success: true, deduplicated: true });
      return;
    }

    // Validate signature
    const isValidSignature = await this.webhookHandler.validateSignature(body, signature);
    if (!isValidSignature) {
      this.securityLog.record({
        type: signature ? "webhook_signature_invalid" : "webhook_signature_missing",
        source: this.resolveClientIp(req),
        details: { eventType, delivery },
        severity: "high",
      });
      this.sendErrorResponse(res, 401, "Invalid signature");
      return;
    }

    try {
      const payload = JSON.parse(body);

      // Validate payload structure
      if (!this.webhookHandler.validateWebhookPayload(eventType, payload)) {
        this.sendErrorResponse(res, 400, "Invalid payload structure");
        return;
      }

      // Create webhook event
      const webhookEvent = this.webhookHandler.createWebhookEvent(
        eventType,
        payload,
        signature,
        delivery
      );

      // Process webhook
      const result = await this.webhookHandler.processWebhookEvent(webhookEvent);

      // Track delivery as processed
      if (delivery) {
        this.trackDelivery(delivery);
      }

      if (result.success) {
        // Store events
        if (result.events.length > 0) {
          await this.eventStore.storeEvents(result.events);

          // Notify subscribers
          for (const event of result.events) {
            await this.subscriptionManager.notifySubscribers(event);
          }
        }

        this.sendJSONResponse(res, 200, {
          success: true,
          eventsGenerated: result.events.length,
          skipped: result.skipped,
          reason: result.reason,
        });
      } else {
        this.sendJSONResponse(res, 400, {
          success: false,
          errors: result.errors,
        });
      }
    } catch (error) {
      this.logger.error("Error processing webhook:", error);
      this.sendErrorResponse(res, 400, "Invalid JSON payload");
    }
  }

  /**
   * Handle SSE connection
   */
  private async handleSSEConnection(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    expiresAt: number | null
  ): Promise<void> {
    if (!this.options.enableSSE) {
      this.sendErrorResponse(res, 503, "SSE not enabled");
      return;
    }

    const clientId =
      new URL(req.url || "/", "http://localhost").searchParams.get("clientId") ||
      `client-${Date.now()}`;
    const lastEventId = req.headers["last-event-id"] as string;

    // Set SSE headers
    const allowedOrigin = this.resolveAllowedOrigin(req);
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      ...(allowedOrigin
        ? {
            "Access-Control-Allow-Origin": allowedOrigin,
            "Access-Control-Allow-Headers": "Cache-Control",
          }
        : {}),
    });

    // Create SSE connection
    const connectionId = `sse-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const connection: SSEConnection = {
      id: connectionId,
      response: res,
      lastEventId,
      clientId,
      createdAt: new Date().toISOString(),
    };

    this.sseConnections.set(connectionId, connection);

    // Send initial connection event
    this.sendSSEEvent(res, "connected", { connectionId, clientId });

    // Handle connection close
    let expiryTimer: NodeJS.Timeout | undefined;
    req.on("close", () => {
      clearTimeout(expiryTimer);
      this.sseConnections.delete(connectionId);
      this.logger.debug(`SSE connection ${connectionId} closed`);
    });

    // A stream must not outlive the credential that opened it: at `exp`, tell the
    // client why and end the response so it re-authenticates.
    if (expiresAt !== null) {
      const armExpiry = (): void => {
        const remainingMs = expiresAt * 1000 - Date.now();
        if (remainingMs <= 0) {
          this.sendSSEEvent(res, "auth_expired", { reason: "token_expired" });
          res.end();
          return;
        }
        expiryTimer = setTimeout(armExpiry, Math.min(remainingMs, WebhookServer.MAX_TIMER_MS));
        expiryTimer.unref();
      };
      armExpiry();
    }

    // Send missed events if lastEventId is provided
    if (lastEventId) {
      try {
        const missedEvents = await this.eventStore.getEventsSince(lastEventId, 100);
        for (const event of missedEvents) {
          this.sendResourceEvent(res, event);
        }
      } catch (error) {
        this.logger.error("Error sending missed events:", error);
      }
    }

    this.logger.info(`SSE connection established: ${connectionId} for client ${clientId}`);
  }

  /**
   * Handle create subscription
   */
  private async handleCreateSubscription(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const body = await this.readRequestBody(req);

    try {
      const subscriptionData = JSON.parse(body);

      // Validate required fields
      if (!subscriptionData.clientId || !subscriptionData.transport) {
        this.sendErrorResponse(res, 400, "Missing required fields: clientId, transport");
        return;
      }

      // Create subscription
      const subscriptionId = this.subscriptionManager.subscribe({
        clientId: subscriptionData.clientId,
        filters: subscriptionData.filters || [],
        transport: subscriptionData.transport,
        endpoint: subscriptionData.endpoint,
        expiresAt: subscriptionData.expiresAt,
        metadata: subscriptionData.metadata,
      });

      this.sendJSONResponse(res, 201, {
        subscriptionId,
        success: true,
      });
    } catch (error) {
      this.logger.error("Error creating subscription:", error);
      this.sendErrorResponse(res, 400, "Invalid subscription data");
    }
  }

  /**
   * Handle delete subscription
   */
  private async handleDeleteSubscription(
    _req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string
  ): Promise<void> {
    const subscriptionId = pathname.split("/").pop();

    if (!subscriptionId) {
      this.sendErrorResponse(res, 400, "Missing subscription ID");
      return;
    }

    const success = this.subscriptionManager.unsubscribe(subscriptionId);

    if (success) {
      this.sendJSONResponse(res, 200, { success: true });
    } else {
      this.sendErrorResponse(res, 404, "Subscription not found");
    }
  }

  /**
   * Handle event replay
   */
  private async handleEventReplay(
    _req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string
  ): Promise<void> {
    const timestamp = pathname.split("/").pop();

    if (!timestamp) {
      this.sendErrorResponse(res, 400, "Missing timestamp");
      return;
    }

    try {
      const events = await this.eventStore.getEventsFromTimestamp(timestamp, 1000);
      this.sendJSONResponse(res, 200, { events: events.map(toCloudEvent) });
    } catch (error) {
      this.logger.error("Error replaying events:", error);
      this.sendErrorResponse(res, 500, "Error replaying events");
    }
  }

  /**
   * Handle recent events
   */
  private async handleRecentEvents(
    _req: http.IncomingMessage,
    res: http.ServerResponse,
    query: URLSearchParams
  ): Promise<void> {
    const limit = parseInt(query.get("limit") ?? "", 10) || undefined;

    try {
      const page = await this.eventStore.getEventsPage({
        limit,
        cursor: query.get("cursor") ?? undefined,
        resourceType: query.get("resourceType") ?? undefined,
        resourceId: query.get("resourceId") ?? undefined,
        eventType: query.get("eventType") ?? undefined,
        kind: query.get("kind") ?? undefined,
      });
      this.sendJSONResponse(res, 200, {
        events: page.events.map(toCloudEvent),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      });
    } catch (error) {
      if (error instanceof InvalidEventCursorError) {
        this.sendErrorResponse(res, 400, error.message);
        return;
      }
      this.logger.error("Error getting recent events:", error);
      this.sendErrorResponse(res, 500, "Error getting recent events");
    }
  }

  /**
   * Authenticate a request to the events surface. On failure, writes the
   * RFC 6750 / RFC 9728 challenge response and returns undefined. Only reason
   * codes are logged - never the presented credential. On success returns the
   * credential's expiry (epoch seconds) or null when it does not expire.
   */
  private async authorize(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    clientIp: string,
    pathname: string
  ): Promise<{ expiresAt: number | null } | undefined> {
    const result = await this.inboundAuth.authenticate(req.headers.authorization);
    if (result.ok) {
      return { expiresAt: result.expiresAt ?? null };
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
        "Events API disabled: EVENTS_AUTH_TOKEN or OAUTH_ISSUER is not configured"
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

  /**
   * Health check. Liveness (`status`) is public so orchestrators can probe it
   * without credentials; the event-store and subscription statistics (storage
   * size, event timestamps, subscriber counts by transport/resource type) are
   * operational metadata and are only returned to authenticated callers.
   */
  private async handleHealthCheck(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const caller = await this.inboundAuth.authenticate(req.headers.authorization);
    if (!caller.ok) {
      this.sendJSONResponse(res, 200, { status: "healthy" });
      return;
    }

    const stats = await this.eventStore.getStats();
    const subscriptionStats = this.subscriptionManager.getStats();

    this.sendJSONResponse(res, 200, {
      status: "healthy",
      server: this.getStatus(),
      events: stats,
      subscriptions: subscriptionStats,
    });
  }

  /**
   * Setup event listeners
   */
  private setupEventListeners(): void {
    // Listen for SSE events
    this.subscriptionManager.on("sseEvent", ({ subscriptions, event }) => {
      this.handleSSEEventNotification(subscriptions, event);
    });
  }

  /**
   * Handle SSE event notification
   */
  private handleSSEEventNotification(
    subscriptions: EventSubscription[],
    event: ResourceEvent
  ): void {
    for (const subscription of subscriptions) {
      // Find SSE connections for this subscription
      for (const connection of this.sseConnections.values()) {
        if (connection.clientId === subscription.clientId) {
          this.sendResourceEvent(connection.response, event);
        }
      }
    }
  }

  /** Send a stored event as a CloudEvents 1.0 JSON frame on the SSE stream. */
  private sendResourceEvent(res: http.ServerResponse, event: ResourceEvent): void {
    this.sendSSEEvent(res, "event", toCloudEvent(event));
  }

  /**
   * Send SSE event
   */
  private sendSSEEvent(res: http.ServerResponse, type: string, data: object): void {
    try {
      const eventId = ("id" in data && data.id) || Date.now();
      const eventData = `event: ${type}\ndata: ${JSON.stringify(data)}\nid: ${eventId}\n\n`;
      res.write(eventData);
    } catch (error) {
      this.logger.error("Error sending SSE event:", error);
    }
  }

  /**
   * Read request body
   */
  private async readRequestBody(req: http.IncomingMessage): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let body = "";
      let size = 0;
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > WebhookServer.MAX_WEBHOOK_BODY_SIZE) {
          req.destroy();
          reject(Object.assign(new Error("Payload Too Large"), { statusCode: 413 }));
          return;
        }
        body += chunk.toString();
      });
      req.on("end", () => resolve(body));
      req.on("error", reject);
    });
  }

  /**
   * Set CORS headers
   */
  private setCORSHeaders(req: http.IncomingMessage, res: http.ServerResponse): void {
    const allowedOrigin = this.resolveAllowedOrigin(req);
    if (allowedOrigin) {
      res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, X-Hub-Signature-256, X-GitHub-Event, X-GitHub-Delivery"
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

  /**
   * Resolve the allowed origin from request against the allowlist.
   * Returns the reflected origin, '*', or undefined (no CORS headers).
   */
  private resolveAllowedOrigin(req: http.IncomingMessage): string | undefined {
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
   * Set security response headers
   */
  private setSecurityHeaders(res: http.ServerResponse): void {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-XSS-Protection", "0");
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
    const limit = WEBHOOK_RATE_LIMIT;
    const window = WEBHOOK_RATE_WINDOW_MS;
    const entry = this.rateLimitMap.get(ip);
    if (!entry || now - entry.windowStart >= window) {
      if (!entry && this.rateLimitMap.size >= WebhookServer.MAX_RATE_LIMIT_ENTRIES) {
        this.evictExpiredRateLimits(now);
        if (this.rateLimitMap.size >= WebhookServer.MAX_RATE_LIMIT_ENTRIES) {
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

  /** Drop every rate-limit window that has already expired. */
  private evictExpiredRateLimits(now = Date.now()): void {
    for (const [ip, entry] of this.rateLimitMap) {
      if (now - entry.windowStart >= WEBHOOK_RATE_WINDOW_MS) {
        this.rateLimitMap.delete(ip);
      }
    }
  }

  private startRateLimitSweep(): void {
    this.stopRateLimitSweep();
    this.rateLimitSweepTimer = setInterval(
      () => this.evictExpiredRateLimits(),
      WEBHOOK_RATE_WINDOW_MS
    );
    this.rateLimitSweepTimer.unref();
  }

  private stopRateLimitSweep(): void {
    if (this.rateLimitSweepTimer) {
      clearInterval(this.rateLimitSweepTimer);
      this.rateLimitSweepTimer = undefined;
    }
  }

  /**
   * Track a processed delivery ID with bounded FIFO eviction.
   */
  private trackDelivery(delivery: string): void {
    this.processedDeliveries.add(delivery);
    this.processedDeliveriesOrder.push(delivery);
    while (this.processedDeliveriesOrder.length > WebhookServer.MAX_DELIVERY_CACHE) {
      const oldest = this.processedDeliveriesOrder.shift();
      if (oldest === undefined) {
        break;
      }
      this.processedDeliveries.delete(oldest);
    }
  }

  /**
   * Send JSON response
   */
  private sendJSONResponse(res: http.ServerResponse, statusCode: number, data: unknown): void {
    res.writeHead(statusCode, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  }

  /**
   * Send error response
   */
  private sendErrorResponse(res: http.ServerResponse, statusCode: number, message: string): void {
    res.writeHead(statusCode, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: message }));
  }

  getSecurityLog(): SecurityAuditLog {
    return this.securityLog;
  }
}
