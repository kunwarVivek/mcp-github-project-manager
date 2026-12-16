/**
 * Domain Events System
 *
 * Base class for the events published on the DomainEventBus (agent lifecycle,
 * Copilot pull requests, pool webhook signals).
 *
 * ## Design Decisions
 * - Events are immutable value objects
 * - Each event has a timestamp, aggregate ID, and event type
 * - Events can carry additional data specific to the event type
 *
 * ## Usage
 * ```typescript
 * domainEventBus.publish(AgentRegisteredEvent.create({ ... }));
 * domainEventBus.subscribeByNameAsync("AgentRegistered", async (event) => { ... });
 * ```
 */

import type { ResourceType } from "../resource-types";

/**
 * Base class for all domain events
 */
export abstract class DomainEvent<T = unknown> {
  /**
   * Unique identifier for this event instance
   */
  public readonly eventId: string;

  /**
   * The type of event (e.g., 'AgentRegistered', 'PoolWebhookSignal')
   */
  public abstract readonly eventType: string;

  /**
   * The type of resource this event relates to
   */
  public abstract readonly resourceType: ResourceType;

  /**
   * The ID of the aggregate (resource) this event relates to
   */
  public readonly aggregateId: string;

  /**
   * When this event occurred
   */
  public readonly timestamp: Date;

  /**
   * The user or system that caused this event
   */
  public readonly causedBy: string;

  /**
   * Additional data specific to this event type
   */
  public readonly data: T;

  protected constructor(aggregateId: string, data: T, causedBy: string = "system") {
    this.eventId = `evt-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    this.aggregateId = aggregateId;
    this.timestamp = new Date();
    this.causedBy = causedBy;
    this.data = data;

    // Freeze the data for immutability
    if (data && typeof data === "object") {
      Object.freeze(data);
    }
  }

  /**
   * Convert to plain object for serialization
   */
  toData(): {
    eventId: string;
    eventType: string;
    resourceType: ResourceType;
    aggregateId: string;
    timestamp: string;
    causedBy: string;
    data: T;
  } {
    return {
      eventId: this.eventId,
      eventType: this.eventType,
      resourceType: this.resourceType,
      aggregateId: this.aggregateId,
      timestamp: this.timestamp.toISOString(),
      causedBy: this.causedBy,
      data: this.data,
    };
  }

  /**
   * Create a string representation
   */
  toString(): string {
    return `${this.eventType}(${this.aggregateId} at ${this.timestamp.toISOString()})`;
  }
}
