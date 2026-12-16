/**
 * Domain Events Module
 *
 * Domain events (agent lifecycle, Copilot pull requests, pool webhook signals) and the bus that carries them.
 */

// Type-only re-exports. Required by `isolatedModules`: these are types, and a
// per-file transpiler (tsx/esbuild/bundlers) would otherwise emit them as real
// runtime imports that fail to resolve.
export type {
  AgentDeregisteredEventData,
  AgentHeartbeatEventData,
  AgentRegisteredEventData,
  CopilotPullRequestAction,
  CopilotPullRequestEventData,
  TaskReclaimedEventData,
  TaskReleasedEventData,
} from "./AgentEvents";

export {
  AgentDeregisteredEvent,
  AgentHeartbeatEvent,
  // Agent events
  AgentRegisteredEvent,
  CopilotPullRequestEvent,
  TaskApprovedEvent,
  TaskCheckedOutEvent,
  TaskCompletedEvent,
  TaskReclaimedEvent,
  TaskRejectedEvent,
  TaskReleasedEvent,
  TaskSubmittedForReviewEvent,
} from "./AgentEvents";
export { DomainEvent } from "./DomainEvent";
export type {
  AsyncEventHandler,
  EventHandler,
  SubscriptionOptions,
} from "./DomainEventBus";
export {
  // Event bus
  DomainEventBus,
  domainEventBus,

  // Types
} from "./DomainEventBus";
