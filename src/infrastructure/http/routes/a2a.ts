import { randomUUID } from "node:crypto";
import type * as http from "node:http";
import { AgentCard, formatSSEErrorEvent, formatSSEEvent, SSE_HEADERS } from "@a2a-js/sdk";
import { A2A_ERROR_CODE } from "@a2a-js/sdk/errors";
import {
  type A2ARequestHandler,
  JsonRpcTransportHandler,
  ServerCallContext,
  type User,
  validateVersion,
} from "@a2a-js/sdk/server";
import { A2A_CARD_PATH, A2A_RPC_PATH } from "../../a2a/agent-card";
import { A2A_ABORT_SIGNAL_KEY } from "../../a2a/PoolRequestHandler";
import type { HttpRoute, HttpRouteContext, HttpRouteDeps } from "./types";

/** What `POST /a2a` and the agent card need; supplied by the composition root when A2A is on. */
export interface A2aConfig {
  requestHandler: A2ARequestHandler;
  agentCard: AgentCard;
}

/** A2A calls reach GitHub; the server-wide webhook socket timeout (5 s) would cut them off. */
const RPC_SOCKET_TIMEOUT_MS = 120_000;
// setTimeout's delay ceiling.
const MAX_TIMER_MS = 2 ** 31 - 1;

type RpcResponse = {
  jsonrpc: string;
  id: string | number | null;
  result?: unknown;
  error?: unknown;
};

function rpcError(id: unknown, error: unknown): RpcResponse {
  return {
    jsonrpc: "2.0",
    id: typeof id === "string" || typeof id === "number" ? id : null,
    error: JsonRpcTransportHandler.mapToJSONRPCError(error),
  };
}

/** The JSON-RPC `id` of a request body, for errors raised before the transport parses it. */
function requestIdOf(body: string): unknown {
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === "object" && parsed !== null && "id" in parsed ? parsed.id : undefined;
  } catch {
    return undefined;
  }
}

/** JSON-RPC errors travel as HTTP 200 (the spec's transport); only a server fault is a 500. */
function statusOf(response: RpcResponse): number {
  const error = response.error;
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return code === A2A_ERROR_CODE.INTERNAL_ERROR ? 500 : 200;
}

/**
 * The A2A v1 binding: the public agent card and one authenticated JSON-RPC endpoint.
 * Routes are mounted only when an A2A request handler was wired in (`A2A_ENABLED`).
 */
export function a2aRoutes(deps: HttpRouteDeps): HttpRoute[] {
  const a2a = deps.a2a;
  if (!a2a) return [];
  const transport = new JsonRpcTransportHandler(a2a.requestHandler);
  const cardJson = AgentCard.toJSON(a2a.agentCard);
  // Open streams, so a stop can abort their generators as well as end their responses.
  const openStreams = new Set<AbortController>();

  const serveStream = async (
    _req: http.IncomingMessage,
    res: http.ServerResponse,
    ctx: HttpRouteContext,
    stream: AsyncGenerator<RpcResponse, void, undefined>,
    abort: AbortController,
    rpcId: unknown
  ): Promise<void> => {
    const iterator = stream[Symbol.asyncIterator]();
    // Failures raised before the first event (unknown task, terminal task) are plain JSON-RPC errors.
    let first: IteratorResult<RpcResponse, void>;
    try {
      first = await iterator.next();
    } catch (error) {
      const response = rpcError(rpcId, error);
      ctx.json(statusOf(response), response);
      return;
    }

    // A stream is long-lived: lift the socket timeout, end it when the client leaves, and do
    // not let it outlive the credential that opened it.
    ctx.keepOpen();
    // Joins the shared hub: `SseHub.closeAll()` ends it at shutdown with the other streams.
    const connectionId = `a2a-${randomUUID()}`;
    deps.sse.add({
      id: connectionId,
      response: res,
      clientId: connectionId,
      createdAt: new Date().toISOString(),
    });
    openStreams.add(abort);
    let expiryTimer: NodeJS.Timeout | undefined;
    const expiresAt = ctx.auth?.expiresAt;
    if (expiresAt !== undefined) {
      const remainingMs = Math.max(0, expiresAt * 1000 - Date.now());
      expiryTimer = setTimeout(() => abort.abort(), Math.min(remainingMs, MAX_TIMER_MS));
      expiryTimer.unref();
    }
    res.on("close", () => {
      clearTimeout(expiryTimer);
      openStreams.delete(abort);
      deps.sse.remove(connectionId);
      abort.abort();
      void iterator.return?.();
    });

    res.writeHead(200, SSE_HEADERS);
    try {
      if (!first.done) res.write(formatSSEEvent(first.value));
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
        if (res.writableEnded || res.destroyed) break;
        res.write(formatSSEEvent(next.value));
      }
    } catch (error) {
      deps.logger.warn("A2A stream failed", error);
      if (!res.writableEnded) res.write(formatSSEErrorEvent(rpcError(rpcId, error)));
    } finally {
      clearTimeout(expiryTimer);
      openStreams.delete(abort);
      deps.sse.remove(connectionId);
      if (!res.writableEnded) res.end();
    }
  };

  return [
    {
      method: "GET",
      path: A2A_CARD_PATH,
      auth: "public",
      async handle(_req, res, ctx) {
        res.setHeader("Cache-Control", "public, max-age=300");
        ctx.json(200, cardJson);
      },
    },
    {
      method: "POST",
      path: A2A_RPC_PATH,
      auth: "inbound",
      onStop() {
        for (const abort of openStreams) abort.abort();
        openStreams.clear();
      },
      async handle(req, res, ctx) {
        req.socket.setTimeout(RPC_SOCKET_TIMEOUT_MS);
        const body = await ctx.readBody();
        const abort = new AbortController();
        const user: User = {
          isAuthenticated: true,
          userName: ctx.auth?.subject ?? ctx.auth?.method ?? "",
        };
        const versionHeader = req.headers["a2a-version"];
        const callContext = new ServerCallContext({
          user,
          requestedVersion: Array.isArray(versionHeader) ? versionHeader[0] : versionHeader,
          state: new Map<string, unknown>([[A2A_ABORT_SIGNAL_KEY, abort.signal]]),
        });
        try {
          validateVersion(callContext.requestedVersion, a2a.agentCard, "JSONRPC");
        } catch (error) {
          ctx.json(200, rpcError(requestIdOf(body), error));
          return;
        }

        const result = await transport.handle(body, callContext);
        if (Symbol.asyncIterator in result) {
          await serveStream(req, res, ctx, result, abort, requestIdOf(body));
          return;
        }
        ctx.json(statusOf(result), result);
      },
    },
  ];
}
