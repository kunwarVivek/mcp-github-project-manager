import type * as http from "node:http";
import { z } from "zod";
import { toCloudEvent } from "../../events/EventEnvelope";
import { InvalidEventCursorError } from "../../events/EventStore";
import { SubscriptionLimitError } from "../../events/EventSubscriptionManager";
import { subscribeInputSchema } from "../../tools/compound/tools/manage_events/schema";
import type { SSEConnection } from "./sse-hub";
import type { HttpRoute, HttpRouteContext, HttpRouteDeps } from "./types";

const subscribeBodySchema = subscribeInputSchema.extend({
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const REPLAY_PAGE = 100;

// setTimeout's delay ceiling.
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Everything under /events/ requires inbound authentication (fail closed). */
export function eventRoutes(deps: HttpRouteDeps): HttpRoute[] {
  const { eventStore, subscriptionManager, sse, logger } = deps;

  const stream = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    ctx: HttpRouteContext
  ): Promise<void> => {
    if (!deps.enableSSE) {
      ctx.error(503, "SSE not enabled");
      return;
    }

    const clientId = ctx.query.get("clientId") || `client-${Date.now()}`;
    const lastEventId = req.headers["last-event-id"] as string;

    ctx.keepOpen();
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      ...(ctx.allowedOrigin
        ? {
            "Access-Control-Allow-Origin": ctx.allowedOrigin,
            "Access-Control-Allow-Headers": "Cache-Control",
          }
        : {}),
    });

    const connectionId = `sse-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const connection: SSEConnection = {
      id: connectionId,
      response: res,
      lastEventId,
      clientId,
      createdAt: new Date().toISOString(),
    };
    sse.sendEvent(res, "connected", { connectionId, clientId });

    let expiryTimer: NodeJS.Timeout | undefined;
    let closed = false;
    req.on("close", () => {
      closed = true;
      clearTimeout(expiryTimer);
      sse.remove(connectionId);
      logger.debug(`SSE connection ${connectionId} closed`);
    });

    // A stream must not outlive the credential that opened it: at `exp`, tell the
    // client why and end the response so it re-authenticates.
    const expiresAt = ctx.auth?.expiresAt ?? null;
    if (expiresAt !== null) {
      const armExpiry = (): void => {
        const remainingMs = expiresAt * 1000 - Date.now();
        if (remainingMs <= 0) {
          sse.sendEvent(res, "auth_expired", { reason: "token_expired" });
          res.end();
          return;
        }
        expiryTimer = setTimeout(armExpiry, Math.min(remainingMs, MAX_TIMER_MS));
        expiryTimer.unref();
      };
      armExpiry();
    }

    // Replays every stored event after `cursor` that this client subscribed to, page by page,
    // recording the ids it wrote; stops as soon as the client is gone.
    const replayFrom = async (start: string, replayed: Set<string>): Promise<void> => {
      let cursor = start;
      for (;;) {
        const page = await eventStore.getEventsSince(cursor, REPLAY_PAGE);
        for (const event of page) {
          if (closed) return;
          const wanted = subscriptionManager
            .getSubscriptionsForEvent(event)
            .some((s) => s.clientId === clientId && s.transport === "sse");
          if (wanted) {
            sse.sendResourceEvent(res, event);
            replayed.add(event.id);
          }
        }
        if (page.length > 0) cursor = page[page.length - 1].id;
        if (page.length < REPLAY_PAGE || closed) return;
      }
    };

    if (lastEventId) {
      // Register first so no live event is missed, but queue live frames until the replay is
      // done; then flush them in arrival order, skipping ids the replay already wrote.
      const replayed = new Set<string>();
      connection.pending = [];
      if (!closed) sse.add(connection);
      try {
        await replayFrom(lastEventId, replayed);
      } catch (error) {
        logger.error("Error sending missed events:", error);
      }
      const queued = connection.pending;
      connection.pending = undefined;
      if (!closed) {
        for (const event of queued) {
          if (!replayed.has(event.id)) sse.sendResourceEvent(res, event);
        }
      }
    } else if (!closed) {
      sse.add(connection);
    }

    logger.info(`SSE connection established: ${connectionId} for client ${clientId}`);
  };

  const subscribe = async (
    _req: http.IncomingMessage,
    _res: http.ServerResponse,
    ctx: HttpRouteContext
  ): Promise<void> => {
    const body = await ctx.readBody();
    try {
      const data = JSON.parse(body);
      if (typeof data.clientId !== "string" || data.clientId === "") {
        ctx.error(400, "Missing required field: clientId (a non-empty string)");
        return;
      }
      const transport = data.transport ?? "sse";
      if (transport !== "sse" && transport !== "internal") {
        ctx.error(400, "Unsupported transport: use 'sse' (default) or 'internal'");
        return;
      }
      const parsed = subscribeBodySchema.safeParse({ ...data, transport });
      if (!parsed.success) {
        ctx.error(400, `Invalid subscription data: ${parsed.error.issues[0]?.message}`);
        return;
      }
      const subscriptionId = subscriptionManager.subscribe({
        clientId: parsed.data.clientId,
        filters: parsed.data.filters,
        transport: parsed.data.transport,
        expiresAt: parsed.data.expiresAt,
        metadata: parsed.data.metadata,
      });
      ctx.json(201, { subscriptionId, success: true });
    } catch (error) {
      if (error instanceof SubscriptionLimitError) {
        ctx.error(429, error.message);
        return;
      }
      logger.error("Error creating subscription:", error);
      ctx.error(400, "Invalid subscription data");
    }
  };

  const unsubscribe = async (
    _req: http.IncomingMessage,
    _res: http.ServerResponse,
    ctx: HttpRouteContext
  ): Promise<void> => {
    const subscriptionId = ctx.pathname.split("/").pop();
    if (!subscriptionId) {
      ctx.error(400, "Missing subscription ID");
      return;
    }
    if (subscriptionManager.unsubscribe(subscriptionId)) {
      ctx.json(200, { success: true });
    } else {
      ctx.error(404, "Subscription not found");
    }
  };

  const replay = async (
    _req: http.IncomingMessage,
    _res: http.ServerResponse,
    ctx: HttpRouteContext
  ): Promise<void> => {
    const timestamp = ctx.pathname.split("/").pop();
    if (!timestamp) {
      ctx.error(400, "Missing timestamp");
      return;
    }
    try {
      const events = await eventStore.getEventsFromTimestamp(timestamp, 1000);
      ctx.json(200, { events: events.map(toCloudEvent) });
    } catch (error) {
      logger.error("Error replaying events:", error);
      ctx.error(500, "Error replaying events");
    }
  };

  const recent = async (
    _req: http.IncomingMessage,
    _res: http.ServerResponse,
    ctx: HttpRouteContext
  ): Promise<void> => {
    const query = ctx.query;
    const limit = parseInt(query.get("limit") ?? "", 10) || undefined;
    try {
      const page = await eventStore.getEventsPage({
        limit,
        cursor: query.get("cursor") ?? undefined,
        resourceType: query.get("resourceType") ?? undefined,
        resourceId: query.get("resourceId") ?? undefined,
        eventType: query.get("eventType") ?? undefined,
        kind: query.get("kind") ?? undefined,
      });
      ctx.json(200, {
        events: page.events.map(toCloudEvent),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      });
    } catch (error) {
      if (error instanceof InvalidEventCursorError) {
        ctx.error(400, error.message);
        return;
      }
      logger.error("Error getting recent events:", error);
      ctx.error(500, "Error getting recent events");
    }
  };

  return [
    { method: "GET", path: "/events/stream", auth: "inbound", handle: stream },
    { method: "POST", path: "/events/subscribe", auth: "inbound", handle: subscribe },
    {
      method: "DELETE",
      path: { prefix: "/events/subscribe/" },
      auth: "inbound",
      handle: unsubscribe,
    },
    { method: "GET", path: { prefix: "/events/replay/" }, auth: "inbound", handle: replay },
    { method: "GET", path: "/events/recent", auth: "inbound", handle: recent },
    // Unknown /events/* paths and wrong methods answer 404 only after authentication,
    // so an unauthenticated caller cannot probe which event routes exist.
    {
      method: "*",
      path: { prefix: "/events/" },
      auth: "inbound",
      async handle(_req, _res, ctx) {
        ctx.error(404, "Not found");
      },
    },
  ];
}
