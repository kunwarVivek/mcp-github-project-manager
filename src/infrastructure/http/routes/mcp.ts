import type * as http from "node:http";
import { createMcpHandler, type McpHttpHandler } from "@modelcontextprotocol/server";
import { runAsCaller } from "../../mcp/caller-context";
import { parseToolPreset, TOOL_PRESETS, type ToolPreset } from "../../tools/compound/tool-presets";
import type { HttpRoute, HttpRouteContext, HttpRouteDeps } from "./types";

/** The path the remote MCP endpoint is served on. Advertise it as the RFC 9728 resource. */
export const MCP_HTTP_PATH = "/mcp";

/**
 * A tool call can run for minutes (a bulk GitHub write, an AI call). The server-wide
 * socket timeout (`HTTP_TIMEOUT_MS`, 5 s by default) is meant for webhook
 * deliveries and would cut such a call off mid-flight, so /mcp gets its own cap.
 */
export const MCP_SOCKET_TIMEOUT_MS = 300_000;

const HOP_BY_HOP_RESPONSE_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding"]);

/** A Node request as a web `Request`, body already read (the 1 MB server limit applies). */
function toWebRequest(req: http.IncomingMessage, body: string, signal: AbortSignal): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else headers.set(name, value);
  }
  const origin = `http://${req.headers.host ?? "localhost"}`;
  const method = req.method ?? "POST";
  const hasBody = method !== "GET" && method !== "HEAD";
  return new Request(new URL(req.url ?? MCP_HTTP_PATH, origin), {
    method,
    headers,
    body: hasBody ? body : undefined,
    signal,
  });
}

/** Copy a web `Response` onto the Node response, streaming SSE bodies as they arrive. */
async function sendWebResponse(response: Response, res: http.ServerResponse): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    if (!HOP_BY_HOP_RESPONSE_HEADERS.has(name)) headers[name] = value;
  });
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) {
        await new Promise<void>((resolve) => {
          const release = () => {
            res.off("drain", release);
            res.off("close", release);
            resolve();
          };
          res.once("drain", release);
          res.once("close", release);
        });
      }
      if (res.destroyed) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    res.end();
  }
}

/**
 * Browsers attach `Origin` to cross-site requests; a request with one that is not
 * on the `HTTP_ALLOWED_ORIGINS` allowlist is a DNS-rebinding / CSRF attempt
 * (MCP transport spec: servers MUST validate Origin). Non-browser clients send none.
 */
function originRejected(req: http.IncomingMessage, ctx: HttpRouteContext): boolean {
  return req.headers.origin !== undefined && ctx.allowedOrigin === undefined;
}

/**
 * POST /mcp - the same tool surface as stdio over stateless Streamable HTTP
 * (MCP 2026-07-28; 2025-era clients are served statelessly by the SDK's
 * fallback). Every request gets a fresh server from `deps.mcpServerFactory`, so
 * no state is shared between clients. GET/DELETE are 405: there is no session
 * and no standing GET stream. The authenticated principal becomes the audit
 * actor for the calls the request makes. `?preset=<name>` (worker, reviewer,
 * orchestrator, pm, exec, all) lists only that role's tools; an unknown name is a 400
 * naming the valid ones, and no preset means the process's `MCP_TOOL_PRESET`.
 */
export function mcpRoutes(deps: HttpRouteDeps): HttpRoute[] {
  const factory = deps.mcpServerFactory;
  if (!factory) return [];
  // One handler per role preset, built on first use: a handler's server factory takes no
  // request, so the preset a session lists tools for is fixed when its handler is made.
  const handlers = new Map<ToolPreset | undefined, McpHttpHandler>();
  const handlerFor = (preset: ToolPreset | undefined): McpHttpHandler => {
    let handler = handlers.get(preset);
    if (!handler) {
      handler = createMcpHandler(() => factory(preset), {
        onerror: (error) => deps.logger.warn(`MCP request error: ${error.message}`),
      });
      handlers.set(preset, handler);
    }
    return handler;
  };

  return [
    {
      method: "POST",
      path: MCP_HTTP_PATH,
      auth: "inbound",
      async handle(req, res, ctx) {
        if (originRejected(req, ctx)) {
          deps.securityLog.record({
            type: "cors_origin_rejected",
            source: ctx.clientIp,
            details: { path: ctx.pathname, origin: String(req.headers.origin) },
            severity: "medium",
          });
          ctx.error(403, "Forbidden: Origin not allowed");
          return;
        }
        const requested = ctx.query.get("preset");
        const preset = requested === null ? undefined : parseToolPreset(requested);
        if (requested !== null && preset === undefined) {
          ctx.error(
            400,
            `Unknown tool preset "${requested}". Valid presets: ${TOOL_PRESETS.join(", ")}.`
          );
          return;
        }
        req.socket.setTimeout(MCP_SOCKET_TIMEOUT_MS);
        const body = await ctx.readBody();

        // Abort the exchange when the client goes away before the response ends.
        const abort = new AbortController();
        res.once("close", () => {
          if (!res.writableFinished) abort.abort();
        });

        const request = toWebRequest(req, body, abort.signal);
        // An unauthenticated caller (dev opt-out) is gated as an ordinary principal, not as the stdio operator.
        const principal =
          ctx.auth?.subject ?? (ctx.auth?.method === "unauthenticated" ? "anonymous" : undefined);
        const response = await runAsCaller(principal, () => handlerFor(preset).fetch(request));
        await sendWebResponse(response, res);
      },
      async onStop() {
        await Promise.all([...handlers.values()].map((handler) => handler.close()));
        handlers.clear();
      },
    },
  ];
}
