import { EventEmitter } from "node:events";
import type { ResourceType } from "../../domain/resource-types";
import { type ILogger, Logger } from "../logger/index";
import type { ResourceEvent } from "./GitHubWebhookHandler";

export interface EventFilter {
  resourceType?: ResourceType;
  eventType?: ResourceEvent["type"];
  /** Fine-grained kind, e.g. `check_run.completed`, `insight.raised`. */
  kind?: string;
  resourceId?: string;
  tags?: string[];
  source?: ResourceEvent["source"];
}

export interface EventSubscription {
  id: string;
  clientId: string;
  filters: EventFilter[];
  /** `sse`: pushed to the client's /events/stream connection (matched by clientId). `internal`: in-process only. */
  transport: "sse" | "internal";
  lastEventId?: string;
  createdAt: string;
  expiresAt?: string;
  active: boolean;
  metadata?: Record<string, unknown>;
}

export interface SubscriptionStats {
  totalSubscriptions: number;
  activeSubscriptions: number;
  subscriptionsByTransport: Record<string, number>;
  subscriptionsByResourceType: Record<string, number>;
}

/** Subscriptions one client may hold at once; each `/mcp` call that subscribes adds one. */
export const MAX_SUBSCRIPTIONS_PER_CLIENT = 50;

/** How often expired subscriptions are swept while the manager runs. */
const EXPIRY_SWEEP_INTERVAL_MS = 60_000;

/** Raised by `subscribe` when a client already holds {@link MAX_SUBSCRIPTIONS_PER_CLIENT} live subscriptions. */
export class SubscriptionLimitError extends Error {
  readonly code = "SUBSCRIPTION_LIMIT";
  constructor(
    readonly clientId: string,
    readonly limit: number
  ) {
    super(
      `Client ${clientId} already holds ${limit} subscriptions: unsubscribe one or let it expire`
    );
    this.name = "SubscriptionLimitError";
  }
}

/** True when the subscription's `expiresAt` (any ISO-8601 offset form) is at or before `nowMs`. */
function hasExpired(subscription: EventSubscription, nowMs: number): boolean {
  if (!subscription.expiresAt) return false;
  const end = Date.parse(subscription.expiresAt);
  return Number.isFinite(end) && end <= nowMs;
}

function addToSetIndex<K>(index: Map<K, Set<string>>, key: K, id: string): void {
  const ids = index.get(key);
  if (ids) {
    ids.add(id);
  } else {
    index.set(key, new Set([id]));
  }
}

export class EventSubscriptionManager extends EventEmitter {
  private readonly logger: ILogger;
  private subscriptions = new Map<string, EventSubscription>();
  private clientSubscriptions = new Map<string, Set<string>>();
  private resourceTypeIndex = new Map<ResourceType, Set<string>>();
  private eventTypeIndex = new Map<ResourceEvent["type"], Set<string>>();
  /** Subscriptions with a filter the type indices cannot narrow (kind/id/source/tag only, or none). */
  private unindexedSubscriptions = new Set<string>();
  private expiryTimer?: NodeJS.Timeout;

  constructor(logger?: ILogger) {
    super();
    this.setMaxListeners(1000); // Allow many event listeners
    this.logger = logger ?? Logger.getInstance();
  }

  /** Sweeps expired subscriptions periodically (unref'd, idempotent); stop with {@link stopExpirySweep}. */
  startExpirySweep(intervalMs: number = EXPIRY_SWEEP_INTERVAL_MS): void {
    this.stopExpirySweep();
    this.expiryTimer = setInterval(() => this.cleanupExpiredSubscriptions(), intervalMs);
    this.expiryTimer.unref();
  }

  stopExpirySweep(): void {
    if (this.expiryTimer) {
      clearInterval(this.expiryTimer);
      this.expiryTimer = undefined;
    }
  }

  /**
   * Create a new event subscription
   */
  subscribe(subscription: Omit<EventSubscription, "id" | "createdAt" | "active">): string {
    this.assertWithinClientLimit(subscription.clientId);
    const subscriptionId = this.generateSubscriptionId();

    const fullSubscription: EventSubscription = {
      ...subscription,
      id: subscriptionId,
      createdAt: new Date().toISOString(),
      active: true,
    };

    // Store subscription
    this.subscriptions.set(subscriptionId, fullSubscription);

    // Index by client
    addToSetIndex(this.clientSubscriptions, subscription.clientId, subscriptionId);

    // Index by resource types and event types in filters
    this.indexSubscription(subscriptionId, fullSubscription);

    this.logger.info(`Created subscription ${subscriptionId} for client ${subscription.clientId}`);
    this.emit("subscriptionCreated", fullSubscription);

    return subscriptionId;
  }

  /**
   * Remove a subscription
   */
  unsubscribe(subscriptionId: string): boolean {
    const subscription = this.subscriptions.get(subscriptionId);
    if (!subscription) {
      return false;
    }

    // Remove from indices
    this.removeFromIndices(subscriptionId, subscription);

    // Remove from client index
    const clientSubs = this.clientSubscriptions.get(subscription.clientId);
    if (clientSubs) {
      clientSubs.delete(subscriptionId);
      if (clientSubs.size === 0) {
        this.clientSubscriptions.delete(subscription.clientId);
      }
    }

    // Remove subscription
    this.subscriptions.delete(subscriptionId);

    this.logger.info(`Removed subscription ${subscriptionId} for client ${subscription.clientId}`);
    this.emit("subscriptionRemoved", subscription);

    return true;
  }

  /**
   * Unsubscribe all subscriptions for a client
   */
  unsubscribeClient(clientId: string): number {
    const clientSubs = this.clientSubscriptions.get(clientId);
    if (!clientSubs) {
      return 0;
    }

    const subscriptionIds = Array.from(clientSubs);
    let removedCount = 0;

    for (const subscriptionId of subscriptionIds) {
      if (this.unsubscribe(subscriptionId)) {
        removedCount++;
      }
    }

    this.logger.info(`Removed ${removedCount} subscriptions for client ${clientId}`);
    return removedCount;
  }

  /**
   * Get subscription by ID
   */
  getSubscription(subscriptionId: string): EventSubscription | null {
    return this.subscriptions.get(subscriptionId) || null;
  }

  /**
   * Get all subscriptions for a client
   */
  getClientSubscriptions(clientId: string): EventSubscription[] {
    const subscriptionIds = this.clientSubscriptions.get(clientId);
    if (!subscriptionIds) {
      return [];
    }

    const subscriptions: EventSubscription[] = [];
    for (const id of subscriptionIds) {
      const subscription = this.subscriptions.get(id);
      if (subscription) {
        subscriptions.push(subscription);
      }
    }

    return subscriptions;
  }

  /**
   * Notify subscribers of a new event
   */
  async notifySubscribers(event: ResourceEvent): Promise<void> {
    const matchingSubscriptions = this.getSubscriptionsForEvent(event);

    if (matchingSubscriptions.length === 0) {
      this.logger.debug(`No subscriptions found for event ${event.id}`);
      return;
    }

    this.logger.debug(
      `Notifying ${matchingSubscriptions.length} subscribers for event ${event.id}`
    );

    // Group subscriptions by transport type for efficient processing
    const subscriptionsByTransport = this.groupSubscriptionsByTransport(matchingSubscriptions);

    // Process each transport type
    for (const [transport, subscriptions] of subscriptionsByTransport.entries()) {
      try {
        await this.notifySubscriptionsByTransport(transport, subscriptions, event);
      } catch (error) {
        this.logger.error(`Failed to notify ${transport} subscribers:`, error);
      }
    }
  }

  /**
   * Get subscriptions that match an event
   */
  getSubscriptionsForEvent(event: ResourceEvent): EventSubscription[] {
    const matchingSubscriptions: EventSubscription[] = [];
    const nowMs = Date.now();

    // Get potential matches from indices
    const potentialMatches = new Set<string>();

    // Add subscriptions that match resource type
    const resourceTypeMatches = this.resourceTypeIndex.get(event.resourceType);
    if (resourceTypeMatches) {
      resourceTypeMatches.forEach((id) => {
        potentialMatches.add(id);
      });
    }

    // Add subscriptions that match event type
    const eventTypeMatches = this.eventTypeIndex.get(event.type);
    if (eventTypeMatches) {
      eventTypeMatches.forEach((id) => {
        potentialMatches.add(id);
      });
    }

    // Subscriptions the indices cannot narrow are always candidates
    for (const id of this.unindexedSubscriptions) {
      potentialMatches.add(id);
    }

    // If no index matches, check all subscriptions (for subscriptions with no filters)
    if (potentialMatches.size === 0) {
      this.subscriptions.forEach((_, id) => {
        potentialMatches.add(id);
      });
    }

    // Filter potential matches
    for (const subscriptionId of potentialMatches) {
      const subscription = this.subscriptions.get(subscriptionId);
      if (
        subscription?.active &&
        !hasExpired(subscription, nowMs) &&
        this.eventMatchesSubscription(event, subscription)
      ) {
        matchingSubscriptions.push(subscription);
      }
    }

    return matchingSubscriptions;
  }

  /**
   * Update subscription's last event ID
   */
  updateLastEventId(subscriptionId: string, eventId: string): void {
    const subscription = this.subscriptions.get(subscriptionId);
    if (subscription) {
      subscription.lastEventId = eventId;
      this.subscriptions.set(subscriptionId, subscription);
    }
  }

  /**
   * Deactivate expired subscriptions
   */
  cleanupExpiredSubscriptions(): number {
    const nowMs = Date.now();
    const expiredSubscriptions: string[] = [];

    for (const [id, subscription] of this.subscriptions.entries()) {
      if (hasExpired(subscription, nowMs)) {
        expiredSubscriptions.push(id);
      }
    }

    let removedCount = 0;
    for (const id of expiredSubscriptions) {
      if (this.unsubscribe(id)) {
        removedCount++;
      }
    }

    if (removedCount > 0) {
      this.logger.info(`Cleaned up ${removedCount} expired subscriptions`);
    }

    return removedCount;
  }

  /**
   * Get subscription statistics
   */
  getStats(): SubscriptionStats {
    const stats: SubscriptionStats = {
      totalSubscriptions: this.subscriptions.size,
      activeSubscriptions: 0,
      subscriptionsByTransport: {},
      subscriptionsByResourceType: {},
    };

    for (const subscription of this.subscriptions.values()) {
      if (subscription.active) {
        stats.activeSubscriptions++;
      }

      // Count by transport
      const transport = subscription.transport;
      stats.subscriptionsByTransport[transport] =
        (stats.subscriptionsByTransport[transport] || 0) + 1;

      // Count by resource type (from filters)
      for (const filter of subscription.filters) {
        if (filter.resourceType) {
          const resourceType = filter.resourceType;
          stats.subscriptionsByResourceType[resourceType] =
            (stats.subscriptionsByResourceType[resourceType] || 0) + 1;
        }
      }
    }

    return stats;
  }

  /** Refuses a new subscription from a client at its cap; its own expired ones are dropped first. */
  private assertWithinClientLimit(clientId: string): void {
    const held = this.clientSubscriptions.get(clientId);
    if (!held || held.size < MAX_SUBSCRIPTIONS_PER_CLIENT) return;
    const nowMs = Date.now();
    for (const id of Array.from(held)) {
      const existing = this.subscriptions.get(id);
      if (existing && hasExpired(existing, nowMs)) this.unsubscribe(id);
    }
    if ((this.clientSubscriptions.get(clientId)?.size ?? 0) >= MAX_SUBSCRIPTIONS_PER_CLIENT) {
      throw new SubscriptionLimitError(clientId, MAX_SUBSCRIPTIONS_PER_CLIENT);
    }
  }

  /**
   * Generate unique subscription ID
   */
  private generateSubscriptionId(): string {
    return `sub-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Index subscription for efficient lookup
   */
  private indexSubscription(subscriptionId: string, subscription: EventSubscription): void {
    if (
      subscription.filters.length === 0 ||
      subscription.filters.some((f) => !f.resourceType && !f.eventType)
    ) {
      this.unindexedSubscriptions.add(subscriptionId);
    }
    for (const filter of subscription.filters) {
      // Index by resource type
      if (filter.resourceType) {
        addToSetIndex(this.resourceTypeIndex, filter.resourceType, subscriptionId);
      }

      // Index by event type
      if (filter.eventType) {
        addToSetIndex(this.eventTypeIndex, filter.eventType, subscriptionId);
      }
    }
  }

  /**
   * Remove subscription from indices
   */
  private removeFromIndices(subscriptionId: string, subscription: EventSubscription): void {
    this.unindexedSubscriptions.delete(subscriptionId);
    for (const filter of subscription.filters) {
      // Remove from resource type index
      if (filter.resourceType) {
        const resourceTypeSet = this.resourceTypeIndex.get(filter.resourceType);
        if (resourceTypeSet) {
          resourceTypeSet.delete(subscriptionId);
          if (resourceTypeSet.size === 0) {
            this.resourceTypeIndex.delete(filter.resourceType);
          }
        }
      }

      // Remove from event type index
      if (filter.eventType) {
        const eventTypeSet = this.eventTypeIndex.get(filter.eventType);
        if (eventTypeSet) {
          eventTypeSet.delete(subscriptionId);
          if (eventTypeSet.size === 0) {
            this.eventTypeIndex.delete(filter.eventType);
          }
        }
      }
    }
  }

  /**
   * Check if event matches subscription filters
   */
  private eventMatchesSubscription(event: ResourceEvent, subscription: EventSubscription): boolean {
    // If no filters, match all events
    if (subscription.filters.length === 0) {
      return true;
    }

    // Event must match at least one filter
    return subscription.filters.some((filter) => this.eventMatchesFilter(event, filter));
  }

  /**
   * Check if event matches a specific filter
   */
  private eventMatchesFilter(event: ResourceEvent, filter: EventFilter): boolean {
    // Check resource type
    if (filter.resourceType && filter.resourceType !== event.resourceType) {
      return false;
    }

    // Check event type
    if (filter.eventType && filter.eventType !== event.type) {
      return false;
    }

    // Check fine-grained kind
    if (filter.kind && filter.kind !== event.kind) {
      return false;
    }

    // Check resource ID
    if (filter.resourceId && filter.resourceId !== event.resourceId) {
      return false;
    }

    // Check source
    if (filter.source && filter.source !== event.source) {
      return false;
    }

    // Check tags (if event has metadata with tags)
    if (filter.tags && filter.tags.length > 0) {
      const metadataTags = event.metadata?.tags;
      const eventTags: unknown[] = Array.isArray(metadataTags) ? metadataTags : [];
      const hasMatchingTag = filter.tags.some((tag) => eventTags.includes(tag));
      if (!hasMatchingTag) {
        return false;
      }
    }

    return true;
  }

  /**
   * Group subscriptions by transport type
   */
  private groupSubscriptionsByTransport(
    subscriptions: EventSubscription[]
  ): Map<string, EventSubscription[]> {
    const grouped = new Map<string, EventSubscription[]>();

    for (const subscription of subscriptions) {
      const transport = subscription.transport;
      const group = grouped.get(transport);
      if (group) {
        group.push(subscription);
      } else {
        grouped.set(transport, [subscription]);
      }
    }

    return grouped;
  }

  /**
   * Notify subscriptions by transport type
   */
  private async notifySubscriptionsByTransport(
    transport: string,
    subscriptions: EventSubscription[],
    event: ResourceEvent
  ): Promise<void> {
    switch (transport) {
      case "sse":
        this.emit("sseEvent", { subscriptions, event });
        break;
      case "internal":
        this.emit("internalEvent", { subscriptions, event });
        break;
      default:
        this.logger.warn(`Unknown transport type: ${transport}`);
    }

    // Update last event ID for all notified subscriptions
    for (const subscription of subscriptions) {
      this.updateLastEventId(subscription.id, event.id);
    }
  }
}
