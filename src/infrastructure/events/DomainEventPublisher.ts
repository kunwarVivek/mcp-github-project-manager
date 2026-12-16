import { randomUUID } from "node:crypto";
import type { InsightSubject } from "../../domain/insights/types";
import { ResourceType } from "../../domain/resource-types";
import type { InsightPushEvent } from "../../services/insights/InsightScheduler";
import { Logger } from "../logger/index";
import type { EventStore } from "./EventStore";
import type { EventSubscriptionManager } from "./EventSubscriptionManager";
import type { ResourceEvent } from "./GitHubWebhookHandler";

/** Kinds this server publishes itself (webhook kinds are `<x-github-event>.<action>`). */
export const DOMAIN_EVENT_KINDS = {
  insightRaised: "insight.raised",
  insightWorsened: "insight.worsened",
  insightResolved: "insight.resolved",
  mutationCompleted: "mutation.completed",
  /** Fleet liveness not caused by a tool call (see `AgentBusBridge`). */
  agentHeartbeat: "agent.heartbeat",
  agentDeregistered: "agent.deregistered",
} as const;

export interface DomainEventInput {
  /** e.g. `mutation.completed`, `insight.raised`. */
  kind: string;
  /** Existing resource taxonomy (drives cache invalidation and subscription filters). */
  resourceType: ResourceType;
  resourceId: string;
  /** Coarse lifecycle; default `updated`. */
  type?: ResourceEvent["type"];
  /** What the event is about, e.g. `owner/repo#12`. */
  subject?: string;
  repo?: string;
  data: unknown;
  metadata?: Record<string, unknown>;
  /** `api` for tool-driven mutations (default), `system` for server-originated events. */
  source?: "api" | "system";
}

type StoreLike = Pick<EventStore, "storeEvent">;
type NotifierLike = Pick<EventSubscriptionManager, "notifySubscribers">;

/**
 * Turns server-originated happenings (a tool mutation completed, an insight was
 * raised) into the same stored, subscribable, CloudEvents-serialisable events the
 * webhook path produces, so one stream carries both what GitHub did and what this
 * server did.
 */
export class DomainEventPublisher {
  constructor(
    private readonly store: StoreLike,
    private readonly notifier: NotifierLike,
    private readonly now: () => Date = () => new Date()
  ) {}

  /** Stores the event, then notifies subscribers. Rejects if the store write fails. */
  async publish(input: DomainEventInput): Promise<ResourceEvent> {
    const event: ResourceEvent = {
      id: `${input.kind}-${randomUUID()}`,
      type: input.type ?? "updated",
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      timestamp: this.now().toISOString(),
      data: input.data,
      source: input.source ?? "api",
      kind: input.kind,
      ...(input.subject ? { subject: input.subject } : {}),
      ...(input.repo ? { repo: input.repo } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };
    await this.store.storeEvent(event);
    await this.notifier.notifySubscribers(event);
    return event;
  }
}

let active: DomainEventPublisher | undefined;

/** Composition root registers the publisher once the events surface exists. */
export function setDomainEventPublisher(publisher: DomainEventPublisher | undefined): void {
  active = publisher;
}

/**
 * Fire-and-forget publish for call sites that must never fail because of the event
 * stream (the tool dispatcher after a mutation). Resolves `undefined` when no
 * publisher is registered (events surface not running) or the publish failed
 * (logged); never rejects.
 */
export async function publishDomainEvent(
  input: DomainEventInput
): Promise<ResourceEvent | undefined> {
  if (!active) return undefined;
  try {
    return await active.publish(input);
  } catch (error) {
    Logger.getInstance().warn(`Failed to publish domain event ${input.kind}:`, error);
    return undefined;
  }
}

const RESOURCE_TYPE_BY_SUBJECT: Record<InsightSubject["kind"], ResourceType> = {
  issue: ResourceType.ISSUE,
  pr: ResourceType.PULL_REQUEST,
  milestone: ResourceType.MILESTONE,
  sprint: ResourceType.SPRINT,
  project: ResourceType.PROJECT,
  agent: ResourceType.PROJECT,
  repo: ResourceType.PROJECT,
};

/** `owner/repo` from a ref like `owner/repo#12`; undefined for `#12`, agent ids, etc. */
function repoOfRef(ref: string): string | undefined {
  const match = /^([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)#/.exec(ref);
  return match?.[1];
}

/**
 * Maps a scheduler push to a stream event. The insight itself (evidence, `next`
 * actions) rides in `data` so a subscriber can act without a follow-up read.
 */
export function insightPushToDomainEvent(push: InsightPushEvent): DomainEventInput {
  if (push.kind === "insight.resolved") {
    const { insight } = push;
    const ref = insight?.subject.ref;
    const repo = ref ? repoOfRef(ref) : undefined;
    return {
      kind: push.kind,
      resourceType: insight ? RESOURCE_TYPE_BY_SUBJECT[insight.subject.kind] : ResourceType.PROJECT,
      resourceId: ref ?? push.insightId,
      type: "updated",
      ...(ref ? { subject: ref } : {}),
      ...(repo ? { repo } : {}),
      source: "system",
      data: {
        insightId: push.insightId,
        previousScore: push.previousScore,
        ...(insight ? { insight } : {}),
      },
      metadata: {
        insightId: push.insightId,
        ...(insight ? { type: insight.type, family: insight.family } : {}),
        previousScore: push.previousScore,
      },
    };
  }
  const { insight } = push;
  const repo = repoOfRef(insight.subject.ref);
  return {
    kind: push.kind,
    resourceType: RESOURCE_TYPE_BY_SUBJECT[insight.subject.kind],
    resourceId: insight.subject.ref,
    type: push.kind === "insight.raised" ? "created" : "updated",
    subject: insight.subject.ref,
    ...(repo ? { repo } : {}),
    source: "system",
    data:
      push.previousScore === undefined
        ? { insight }
        : { insight, previousScore: push.previousScore },
    metadata: {
      insightId: insight.id,
      type: insight.type,
      family: insight.family,
      severity: insight.severity,
      score: insight.score,
    },
  };
}
