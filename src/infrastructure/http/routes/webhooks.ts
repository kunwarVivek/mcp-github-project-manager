import type * as http from "node:http";
import { domainEventBus } from "../../../domain/events/DomainEventBus";
import type { RepoAllowList } from "../../../domain/repo-ref";
import { copilotPullRequestEventOf } from "../../events/copilotPullRequest";
import { poolSignalEventOf } from "../../events/poolSignal";
import { defaultWebhookAllowList, webhookScopeOf } from "../../events/webhookScope";
import type { HttpRoute, HttpRouteContext, HttpRouteDeps } from "./types";

const MAX_DELIVERY_CACHE = 10_000;

/**
 * POST /webhooks/github — authenticated by its HMAC signature, not by inbound credentials.
 *
 * Answers, in order: 415 wrong content type, 400 missing event header, 200 already-processed
 * delivery, 401 bad signature, 400 malformed JSON, 200 `skipped` for a signed payload this
 * server cannot use, a repository outside the allow-list or an event type with nothing to
 * record (`ping`, `push`, ...); only 401 / 415 / 413 / unparseable-body 400 count against
 * the caller's failure budget,
 * 500 when the event could not be stored or converted (the delivery is NOT remembered, so a
 * retry of the same delivery id is processed), 200 stored.
 *
 * `allowedRepos` is read per delivery (the configured repository plus GITHUB_REPO_ALLOWLIST).
 */
export function webhookRoutes(
  deps: HttpRouteDeps,
  allowedRepos: () => RepoAllowList = defaultWebhookAllowList
): HttpRoute[] {
  const { webhookHandler, subscriptionManager, eventStore, logger, securityLog } = deps;
  // Idempotency: GitHub redelivers; deduplicate by delivery id with bounded FIFO eviction.
  // A delivery is remembered only once its events are durably stored.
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

    // GitHub signs the bytes it sent: verify over the raw Buffer, decode only afterwards.
    const rawBody = await ctx.readRawBody();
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

    const isValidSignature = await webhookHandler.validateSignature(rawBody, signature);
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

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString("utf8"));
    } catch {
      ctx.error(400, "Invalid JSON payload");
      return;
    }

    // Signed and well-formed JSON, but a shape this server cannot use: acknowledge it. A 4xx
    // would count against GitHub's delivery address (-> 429 on every later delivery, which
    // GitHub never retries) and a retry of the same bytes cannot succeed.
    if (!webhookHandler.validateWebhookPayload(eventType, payload)) {
      logger.debug(`Dropping ${eventType} delivery ${delivery}: unusable payload structure`);
      ctx.json(200, {
        success: true,
        skipped: "invalid_payload_structure",
        eventsGenerated: 0,
        reason: "invalid_payload_structure",
      });
      return;
    }

    // A signed delivery is authentic, not necessarily ours: an org-wide hook also carries
    // other repositories. Acknowledge and drop those (a non-2xx would make GitHub retry and
    // eventually disable the hook); nothing is stored or streamed.
    const scope = webhookScopeOf(payload, allowedRepos());
    if (!scope.allowed) {
      logger.debug(`Dropping ${eventType} delivery for ${scope.subject}: not in the allow-list`);
      ctx.json(200, {
        success: true,
        skipped: true,
        eventsGenerated: 0,
        reason: scope.reason,
      });
      return;
    }

    const webhookEvent = webhookHandler.createWebhookEvent(eventType, payload, signature, delivery);
    const result = await webhookHandler.processWebhookEvent(webhookEvent);

    if (!result.success) {
      logger.error(`Webhook ${eventType} (${delivery}) could not be converted:`, result.errors);
      ctx.json(500, { success: false, errors: result.errors });
      return;
    }

    let storedCount: number | undefined;
    try {
      if (result.events.length > 0) {
        storedCount = await eventStore.storeEvents(result.events);
      }
    } catch (error) {
      logger.error(`Webhook ${eventType} (${delivery}) could not be stored:`, error);
      ctx.error(500, "Event store unavailable; the delivery was not recorded, retry it");
      return;
    }
    if (delivery) trackDelivery(delivery);

    // Every event was already on disk: a redelivery (possibly after a restart). Subscribers
    // and bus listeners saw it the first time.
    if (storedCount === 0) {
      ctx.json(200, { success: true, deduplicated: true });
      return;
    }

    // Stored: a failing subscriber must not turn a recorded delivery into a failed one.
    for (const event of result.events) {
      try {
        await subscriptionManager.notifySubscribers(event);
      } catch (error) {
        logger.error(`Notifying subscribers of ${event.id} failed:`, error);
      }
    }

    // The signature is verified and the delivery recorded: a Copilot PR may move its
    // delegated task, and GitHub-side PR / CI changes refresh the pool picture.
    if (eventType === "pull_request") {
      const copilotPr = copilotPullRequestEventOf(payload);
      if (copilotPr) domainEventBus.publish(copilotPr);
    }
    const poolSignal = poolSignalEventOf(eventType, payload);
    if (poolSignal) domainEventBus.publish(poolSignal);

    ctx.json(200, {
      success: true,
      eventsGenerated: result.events.length,
      skipped: result.skipped,
      reason: result.reason,
    });
  };

  // Exempt from the per-IP limiter: GitHub delivers bursts from a few addresses and never
  // retries a 429; the HMAC signature is what authenticates each delivery.
  return [{ method: "POST", path: "/webhooks/github", auth: "public", rateLimit: "none", handle }];
}
