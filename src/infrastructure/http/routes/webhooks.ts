import type * as http from "node:http";
import { domainEventBus } from "../../../domain/events/DomainEventBus";
import { copilotPullRequestEventOf } from "../../events/copilotPullRequest";
import type { HttpRoute, HttpRouteContext, HttpRouteDeps } from "./types";

const MAX_DELIVERY_CACHE = 10_000;

/** POST /webhooks/github — authenticated by its HMAC signature, not by inbound credentials. */
export function webhookRoutes(deps: HttpRouteDeps): HttpRoute[] {
  const { webhookHandler, subscriptionManager, eventStore, logger, securityLog } = deps;
  // Idempotency: GitHub redelivers; deduplicate by delivery id with bounded FIFO eviction.
  const processedDeliveries = new Set<string>();
  const processedOrder: string[] = [];

  const trackDelivery = (delivery: string): void => {
    processedDeliveries.add(delivery);
    processedOrder.push(delivery);
    while (processedOrder.length > MAX_DELIVERY_CACHE) {
      const oldest = processedOrder.shift();
      if (oldest === undefined) break;
      processedDeliveries.delete(oldest);
    }
  };

  const handle = async (
    req: http.IncomingMessage,
    _res: http.ServerResponse,
    ctx: HttpRouteContext
  ): Promise<void> => {
    const contentType = req.headers["content-type"] || "";
    if (!contentType.startsWith("application/json")) {
      securityLog.record({
        type: "content_type_invalid",
        source: ctx.clientIp,
        details: { contentType },
        severity: "low",
      });
      ctx.error(415, "Unsupported Media Type: expected application/json");
      return;
    }

    const body = await ctx.readBody();
    const signature = req.headers["x-hub-signature-256"] as string;
    const eventType = req.headers["x-github-event"] as string;
    const delivery = req.headers["x-github-delivery"] as string;

    if (!eventType) {
      ctx.error(400, "Missing X-GitHub-Event header");
      return;
    }

    if (delivery && processedDeliveries.has(delivery)) {
      ctx.json(200, { success: true, deduplicated: true });
      return;
    }

    const isValidSignature = await webhookHandler.validateSignature(body, signature);
    if (!isValidSignature) {
      securityLog.record({
        type: signature ? "webhook_signature_invalid" : "webhook_signature_missing",
        source: ctx.clientIp,
        details: { eventType, delivery },
        severity: "high",
      });
      ctx.error(401, "Invalid signature");
      return;
    }

    try {
      const payload = JSON.parse(body);

      if (!webhookHandler.validateWebhookPayload(eventType, payload)) {
        ctx.error(400, "Invalid payload structure");
        return;
      }

      const webhookEvent = webhookHandler.createWebhookEvent(
        eventType,
        payload,
        signature,
        delivery
      );
      const result = await webhookHandler.processWebhookEvent(webhookEvent);

      if (delivery) trackDelivery(delivery);

      // The signature is verified: a Copilot PR may move its delegated task.
      if (eventType === "pull_request") {
        const copilotPr = copilotPullRequestEventOf(payload);
        if (copilotPr) domainEventBus.publish(copilotPr);
      }

      if (result.success) {
        if (result.events.length > 0) {
          await eventStore.storeEvents(result.events);
          for (const event of result.events) {
            await subscriptionManager.notifySubscribers(event);
          }
        }
        ctx.json(200, {
          success: true,
          eventsGenerated: result.events.length,
          skipped: result.skipped,
          reason: result.reason,
        });
      } else {
        ctx.json(400, { success: false, errors: result.errors });
      }
    } catch (error) {
      logger.error("Error processing webhook:", error);
      ctx.error(400, "Invalid JSON payload");
    }
  };

  return [{ method: "POST", path: "/webhooks/github", auth: "public", handle }];
}
