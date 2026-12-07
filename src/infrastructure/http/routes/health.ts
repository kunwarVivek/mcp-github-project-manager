import type { HttpRoute, HttpRouteDeps } from "./types";

/**
 * GET /health. Liveness (`status`) is public so orchestrators can probe it
 * without credentials; the event-store and subscription statistics (storage
 * size, event timestamps, subscriber counts) are operational metadata and are
 * only returned to authenticated callers.
 */
export function healthRoutes(deps: HttpRouteDeps): HttpRoute[] {
  return [
    {
      method: "GET",
      path: "/health",
      auth: "public",
      async handle(req, _res, ctx) {
        const caller = await deps.inboundAuth.authenticate(req.headers.authorization);
        if (!caller.ok) {
          ctx.json(200, { status: "healthy" });
          return;
        }
        ctx.json(200, {
          status: "healthy",
          server: deps.getServerStatus(),
          events: await deps.eventStore.getStats(),
          subscriptions: deps.subscriptionManager.getStats(),
        });
      },
    },
  ];
}
