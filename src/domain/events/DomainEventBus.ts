/**
 * DomainEventBus - Event Publishing and Subscribing
 *
 * This module provides a centralized event bus for domain events.
 * It enables loose coupling between event producers and consumers.
 *
 * ## Design Decisions
 * - Singleton pattern for application-wide event bus
 * - Type-safe subscriptions using generic event types
 * - Subscriptions are keyed by event type name (`eventType`), or `*` for all
 * - Support for both sync and async handlers
 * - Error isolation: handler errors don't affect other handlers
 *
 * ## Usage
 * ```typescript
 * // Subscribe by event type name (async handler)
 * domainEventBus.subscribeByNameAsync("PoolWebhookSignal", async (event) => {
 *   await refresh(event.data.prNumbers);
 * });
 *
 * // Subscribe to everything
 * domainEventBus.subscribeToAll((event) => forward(event));
 *
 * // Publish events
 * domainEventBus.publish(PoolWebhookSignalEvent.create({ ... }));
 * ```
 */

import type { DomainEvent } from "./DomainEvent";

/** Receives a description and the error thrown by a subscriber. */
export type HandlerErrorReporter = (message: string, error: unknown) => void;

/**
 * Event handler function type
 */
export type EventHandler<T extends DomainEvent> = (event: T) => void;

/**
 * Async event handler function type
 */
export type AsyncEventHandler<T extends DomainEvent> = (event: T) => Promise<void>;

/**
 * Subscription options
 */
export interface SubscriptionOptions {
  /** Priority for handler execution (lower = higher priority) */
  priority?: number;
  /** Whether to catch and log errors instead of throwing */
  catchErrors?: boolean;
}

/**
 * Internal subscription record
 */
interface SubscriptionRecord<T extends DomainEvent> {
  handler: EventHandler<T> | AsyncEventHandler<T>;
  options: SubscriptionOptions;
  isAsync: boolean;
}

/**
 * DomainEventBus - Centralized event publishing and subscribing
 */
export class DomainEventBus {
  private static instance: DomainEventBus;

  /**
   * Map of event type to subscriptions
   */
  private subscriptions: Map<string, SubscriptionRecord<DomainEvent>[]> = new Map();

  /**
   * Sink for handler failures. The default prints only the error's name, never
   * its message or stack (those can carry credentials); the composition root
   * replaces it with the redacting logger via setErrorReporter.
   */
  private errorReporter: HandlerErrorReporter = (message, error) => {
    process.stderr.write(`${message} (${error instanceof Error ? error.name : typeof error})\n`);
  };

  private constructor() {}

  /**
   * Replace the handler-error sink (wired once at the composition root).
   */
  setErrorReporter(reporter: HandlerErrorReporter): void {
    this.errorReporter = reporter;
  }

  /**
   * Get the singleton instance
   */
  static getInstance(): DomainEventBus {
    if (!DomainEventBus.instance) {
      DomainEventBus.instance = new DomainEventBus();
    }
    return DomainEventBus.instance;
  }

  /**
   * Reset the singleton (for testing)
   */
  static resetInstance(): void {
    DomainEventBus.instance = undefined as unknown as DomainEventBus;
  }

  // =========================================================================
  // Subscription Methods
  // =========================================================================

  /**
   * Subscribe to a specific event type with async handler by name
   */
  subscribeByNameAsync(
    eventTypeName: string,
    handler: AsyncEventHandler<DomainEvent>,
    options: SubscriptionOptions = {}
  ): () => void {
    const record: SubscriptionRecord<DomainEvent> = {
      handler,
      options: { priority: 0, catchErrors: false, ...options },
      isAsync: true,
    };

    return this.addSubscription(eventTypeName, record);
  }

  /**
   * Subscribe to all events
   */
  subscribeToAll(
    handler: EventHandler<DomainEvent>,
    options: SubscriptionOptions = {}
  ): () => void {
    const record: SubscriptionRecord<DomainEvent> = {
      handler,
      options: { priority: 0, catchErrors: false, ...options },
      isAsync: false,
    };

    return this.addSubscription("*", record);
  }

  // =========================================================================
  // Publishing Methods
  // =========================================================================

  /**
   * Publish a domain event synchronously
   */
  publish<T extends DomainEvent>(event: T): void {
    // Get handlers for this event type
    const handlers = this.getHandlersForEvent(event);

    // Execute handlers in priority order
    for (const record of handlers) {
      try {
        if (record.isAsync) {
          // For sync publish, we execute async handlers but don't await
          // This maintains the sync API while still executing async handlers
          (record.handler as AsyncEventHandler<T>)(event).catch((error) => {
            if (!record.options.catchErrors) {
              this.errorReporter(`Error in async event handler for ${event.eventType}:`, error);
            }
          });
        } else {
          (record.handler as EventHandler<T>)(event);
        }
      } catch (error) {
        if (!record.options.catchErrors) {
          this.errorReporter(`Error in event handler for ${event.eventType}:`, error);
        }
      }
    }
  }

  /**
   * Publish a domain event asynchronously (awaits all handlers)
   */
  async publishAsync<T extends DomainEvent>(event: T): Promise<void> {
    // Get handlers for this event type
    const handlers = this.getHandlersForEvent(event);

    // Execute handlers in priority order
    const promises: Promise<void>[] = [];

    for (const record of handlers) {
      const executeHandler = async (): Promise<void> => {
        try {
          if (record.isAsync) {
            await (record.handler as AsyncEventHandler<T>)(event);
          } else {
            (record.handler as EventHandler<T>)(event);
          }
        } catch (error) {
          if (!record.options.catchErrors) {
            this.errorReporter(`Error in event handler for ${event.eventType}:`, error);
            throw error;
          }
        }
      };

      promises.push(executeHandler());
    }

    await Promise.all(promises);
  }

  // =========================================================================
  // Private Methods
  // =========================================================================

  private addSubscription<T extends DomainEvent>(
    typeName: string,
    record: SubscriptionRecord<T>
  ): () => void {
    const handlers = this.subscriptions.get(typeName) || [];
    handlers.push(record as SubscriptionRecord<DomainEvent>);

    // Sort by priority (lower = higher priority)
    handlers.sort((a, b) => (a.options.priority ?? 0) - (b.options.priority ?? 0));

    this.subscriptions.set(typeName, handlers);

    // Return unsubscribe function
    return () => {
      const currentHandlers = this.subscriptions.get(typeName);
      if (currentHandlers) {
        const index = currentHandlers.indexOf(record as SubscriptionRecord<DomainEvent>);
        if (index !== -1) {
          currentHandlers.splice(index, 1);
        }
      }
    };
  }

  private getHandlersForEvent(event: DomainEvent): SubscriptionRecord<DomainEvent>[] {
    const handlers: SubscriptionRecord<DomainEvent>[] = [];

    // Get handlers for specific event type
    const typeHandlers = this.subscriptions.get(event.eventType);
    if (typeHandlers) {
      handlers.push(...typeHandlers);
    }

    // Get handlers for wildcard subscription
    const wildcardHandlers = this.subscriptions.get("*");
    if (wildcardHandlers) {
      handlers.push(...wildcardHandlers);
    }

    return handlers;
  }
}

/**
 * Singleton instance of the domain event bus
 */
export const domainEventBus = DomainEventBus.getInstance();
