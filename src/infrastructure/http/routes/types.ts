import type * as http from "node:http";
import type { McpServer } from "@modelcontextprotocol/server";
import type { DashboardApi } from "../../dashboard/DashboardApi";
import type { EventStore } from "../../events/EventStore";
import type { EventSubscriptionManager } from "../../events/EventSubscriptionManager";
import type { GitHubWebhookHandler } from "../../events/GitHubWebhookHandler";
import type { ILogger } from "../../logger/index";
import type { TraceParent } from "../../mcp/traceparent";
import type { SecurityAuditLog } from "../../observability/SecurityAuditLog";
import type { ToolPreset } from "../../tools/compound/tool-presets";
import type { InboundAuthAccepted, InboundAuthenticator } from "../auth/InboundAuthenticator";
import type { A2aConfig } from "./a2a";
import type { AguiConfig } from "./agui-hub";
import type { SseHub } from "./sse-hub";

export type HttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * How a route matches the request pathname:
 * - `string`: exact match (`"/health"`)
 * - `RegExp`: tested against the pathname (`/^\/events\/replay\/.+$/`)
 * - `{ prefix }`: pathname starts with the prefix (`{ prefix: "/ui" }` matches `/ui` and `/ui/...`)
 */
export type HttpRoutePath = string | RegExp | { prefix: string };

/**
 * One endpoint (or family of endpoints) on the shared HTTP server.
 *
 * `auth: "inbound"` makes the server authenticate the bearer credential
 * (EVENTS_AUTH_TOKEN and/or OAuth 2.1) before `handle` runs, answering the
 * RFC 6750/9728 challenge itself; `ctx.auth` is then set. `"public"` routes are
 * reached without credentials and must authenticate themselves if they need to
 * (a webhook verifies its HMAC signature, `/health` checks credentials only to
 * decide how much to reveal).
 */
export interface HttpRoute {
  /** One method, several, or `"*"` for any. The first route matching path AND method wins. */
  method: HttpMethod | readonly HttpMethod[] | "*";
  path: HttpRoutePath;
  auth: "public" | "inbound";
  /**
   * `"ip"` (default): counted by the per-IP rate limiter. `"none"`: exempt, for a route that
   * authenticates every request itself and must not drop legitimate bursts (a signed webhook).
   */
  rateLimit?: "ip" | "none";
  handle(req: http.IncomingMessage, res: http.ServerResponse, ctx: HttpRouteContext): Promise<void>;
  /** Called when the server stops (close streams, timers). */
  onStop?(): void | Promise<void>;
}

/**
 * Per-request services provided by the server. Handlers throw an Error carrying a
 * numeric `statusCode` to have the server answer that status; any other throw is a
 * 500 `{ error: "Internal server error" }`.
 */
export interface HttpRouteContext {
  url: URL;
  pathname: string;
  query: URLSearchParams;
  /** Socket address, or the forwarded client when the peer is a trusted proxy. */
  clientIp: string;
  /** Parsed W3C `traceparent` request header; undefined when absent or malformed. */
  trace?: TraceParent;
  /** Set only on `auth: "inbound"` routes. */
  auth?: InboundAuthAccepted;
  /** The request Origin when it is on the allowlist (or `*`); undefined otherwise. */
  allowedOrigin?: string;
  /** Reads the body as UTF-8 text; rejects with `statusCode: 413` above 1 MB. */
  readBody(): Promise<string>;
  /** Reads the body as the exact bytes received (signatures are computed over these); 413 above 1 MB. */
  readRawBody(): Promise<Buffer>;
  /**
   * Call before writing a long-lived (SSE) response: lifts the server-wide socket timeout
   * (`HTTP_TIMEOUT_MS`), which would otherwise destroy a stream that is quiet for longer than it.
   */
  keepOpen(): void;
  json(status: number, data: unknown): void;
  /** Writes the standard `{ error: message }` JSON body. */
  error(status: number, message: string): void;
}

/** What route factories may depend on; extend it when a new module needs another collaborator. */
export interface HttpRouteDeps {
  webhookHandler: GitHubWebhookHandler;
  subscriptionManager: EventSubscriptionManager;
  eventStore: EventStore;
  inboundAuth: InboundAuthenticator;
  sse: SseHub;
  enableSSE: boolean;
  logger: ILogger;
  securityLog: SecurityAuditLog;
  /**
   * Builds a fresh, fully registered MCP server for one /mcp request, listing the tools
   * of `preset` (the request's `?preset=`; undefined = the process default). Absent = the
   * remote MCP endpoint is not mounted.
   */
  mcpServerFactory?: (preset?: ToolPreset) => McpServer;
  /** Read model of the `/api/v1` dashboard API. Absent = the dashboard API is not mounted. */
  dashboardApi?: DashboardApi;
  /** Scope an OAuth caller needs for a dashboard write; a shared-token caller is exempt. */
  dashboardWriteScope: string;
  /** AG-UI dashboard stream (`POST /agui`). Absent = the endpoint is not mounted. */
  agui?: AguiConfig;
  /** A2A v1 adapter (agent card + `POST /a2a`). Absent = neither is mounted. */
  a2a?: A2aConfig;
  /** Current server state for diagnostics endpoints. */
  getServerStatus(): { running: boolean; host: string; port: number; connections: number };
}

/** A feature contributes its routes through one factory with this shape. */
export type HttpRouteFactory = (deps: HttpRouteDeps) => HttpRoute[];
