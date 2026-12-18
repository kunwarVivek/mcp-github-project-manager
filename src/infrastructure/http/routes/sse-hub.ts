import type * as http from "node:http";
import { toCloudEvent } from "../../events/EventEnvelope";
import type { EventSubscription } from "../../events/EventSubscriptionManager";
import type { ResourceEvent } from "../../events/GitHubWebhookHandler";
import type { ILogger } from "../../logger/index";

export interface SSEConnection {
  id: string;
  response: http.ServerResponse;
  subscriptionId?: string;
  lastEventId?: string;
  clientId: string;
  createdAt: string;
  /**
   * Live events that arrived while a Last-Event-ID replay was still writing. Set while the
   * connection is replaying; `broadcast` queues here instead of interleaving with the replay.
   */
  pending?: ResourceEvent[];
}

/** Writes one SSE frame. A dead socket is logged, never thrown. */
export function writeSSEEvent(
  res: http.ServerResponse,
  type: string,
  data: object,
  logger: ILogger
): void {
  try {
    const eventId = ("id" in data && data.id) || Date.now();
    res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\nid: ${eventId}\n\n`);
  } catch (error) {
    logger.error("Error sending SSE event:", error);
  }
}

/** Open `/events/stream` connections; shared by the server (status, shutdown) and the events routes. */
export class SseHub {
  private readonly connections = new Map<string, SSEConnection>();

  constructor(private readonly logger: ILogger) {}

  get size(): number {
    return this.connections.size;
  }

  add(connection: SSEConnection): void {
    this.connections.set(connection.id, connection);
  }

  remove(id: string): void {
    this.connections.delete(id);
  }

  /** Sends a stored event as a CloudEvents 1.0 JSON frame. */
  sendResourceEvent(res: http.ServerResponse, event: ResourceEvent): void {
    writeSSEEvent(res, "event", toCloudEvent(event), this.logger);
  }

  sendEvent(res: http.ServerResponse, type: string, data: object): void {
    writeSSEEvent(res, type, data, this.logger);
  }

  /** Delivers `event` to every connection whose clientId belongs to one of the subscriptions. */
  broadcast(subscriptions: EventSubscription[], event: ResourceEvent): void {
    const clients = new Set(subscriptions.map((s) => s.clientId));
    for (const connection of this.connections.values()) {
      if (!clients.has(connection.clientId)) continue;
      if (connection.pending) connection.pending.push(event);
      else this.sendResourceEvent(connection.response, event);
    }
  }

  closeAll(): void {
    for (const connection of this.connections.values()) {
      connection.response.end();
    }
    this.connections.clear();
  }
}
