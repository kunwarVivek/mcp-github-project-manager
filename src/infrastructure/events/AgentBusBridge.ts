import { AgentDeregisteredEvent, AgentHeartbeatEvent } from "../../domain/events/AgentEvents";
import type { DomainEventBus } from "../../domain/events/DomainEventBus";
import { ResourceType } from "../../domain/resource-types";
import { traceContext } from "../observability/CorrelationContext";
import { DOMAIN_EVENT_KINDS, type DomainEventInput } from "./DomainEventPublisher";

/** At most one heartbeat per agent per window reaches the stream. */
export const HEARTBEAT_COALESCE_WINDOW_MS = 60_000;

const MAX_TRACKED_AGENTS = 1000;

export interface AgentBusBridgeOptions {
  bus: DomainEventBus;
  /** Publishes to the event stream; must not reject (`publishDomainEvent`). */
  publish: (input: DomainEventInput) => Promise<unknown>;
  windowMs?: number;
  now?: () => number;
}

/**
 * Carries fleet liveness from the in-process agent bus to the event stream, so SSE
 * subscribers (reviewer, EM) see a worker beat or leave even when no tool call did it.
 *
 * Only what the stream does not already carry is bridged: an agent bus event raised inside
 * a tool call has a `mutation.completed` twin from the dispatcher, so it is skipped here
 * (the dispatcher runs every call inside a trace context; the A2A pool, webhooks and
 * schedulers do not). Heartbeats are coalesced per agent; deregistrations are rare and never dropped.
 *
 * Returns the unsubscribe function.
 */
export function bridgeAgentBusToEventStream(options: AgentBusBridgeOptions): () => void {
  const { bus, publish } = options;
  const windowMs = options.windowMs ?? HEARTBEAT_COALESCE_WINDOW_MS;
  const now = options.now ?? Date.now;
  const lastBeat = new Map<string, number>();

  const dueToPublish = (agentId: string): boolean => {
    const at = now();
    const previous = lastBeat.get(agentId);
    if (previous !== undefined && at - previous < windowMs) return false;
    if (lastBeat.size >= MAX_TRACKED_AGENTS) {
      for (const [id, beatAt] of lastBeat) {
        if (at - beatAt >= windowMs) lastBeat.delete(id);
      }
    }
    lastBeat.set(agentId, at);
    return true;
  };

  return bus.subscribeToAll(
    (event) => {
      if (traceContext.getStore()) return; // tool-driven: `mutation.completed` already announces it
      if (event instanceof AgentHeartbeatEvent) {
        if (!dueToPublish(event.aggregateId)) return;
        void publish({
          kind: DOMAIN_EVENT_KINDS.agentHeartbeat,
          resourceType: ResourceType.PROJECT,
          resourceId: event.aggregateId,
          subject: event.aggregateId,
          source: "system",
          data: { agentId: event.aggregateId, ...event.data },
        });
      } else if (event instanceof AgentDeregisteredEvent) {
        lastBeat.delete(event.aggregateId);
        void publish({
          kind: DOMAIN_EVENT_KINDS.agentDeregistered,
          resourceType: ResourceType.PROJECT,
          resourceId: event.aggregateId,
          subject: event.aggregateId,
          source: "system",
          data: { agentId: event.aggregateId, ...event.data },
        });
      }
    },
    { catchErrors: true }
  );
}
