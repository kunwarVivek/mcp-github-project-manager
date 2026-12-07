import type { ResourceEvent } from "./GitHubWebhookHandler";

/**
 * CloudEvents 1.0 JSON representation of a {@link ResourceEvent}. Used by the SSE
 * stream, `/events/recent`, `/events/replay` and the `get_recent` action so every
 * consumer sees one spec-conformant envelope.
 * Spec: https://github.com/cloudevents/spec/blob/v1.0.2/cloudevents/formats/json-format.md
 */
export interface CloudEvent<T = unknown> {
  specversion: "1.0";
  id: string;
  /** URI-reference identifying the context the event happened in. */
  source: string;
  /** `io.github.mcp-project-manager.<kind>`, e.g. `...issues.opened`, `...insight.raised`. */
  type: string;
  /** RFC 3339 timestamp. */
  time: string;
  /** The resource the event is about, e.g. `owner/repo#12`. */
  subject: string;
  datacontenttype: "application/json";
  data: T;
}

export interface CloudEventData {
  resourceType: string;
  resourceId: string;
  /** Coarse lifecycle: created | updated | deleted | closed | reopened. */
  action: string;
  /** The GitHub object (webhook) or domain payload (insight, mutation). */
  resource: unknown;
  metadata?: Record<string, unknown>;
}

export const CLOUDEVENT_TYPE_PREFIX = "io.github.mcp-project-manager.";
export const CLOUDEVENT_DEFAULT_SOURCE = "urn:mcp-github-project-manager";

/**
 * Fine-grained event name. Webhook events carry `<x-github-event>.<action>`,
 * domain events carry their own (`insight.raised`, `mutation.completed`);
 * anything older falls back to `<resourceType>.<lifecycle>`.
 */
export function eventKind(event: ResourceEvent): string {
  return event.kind ?? `${event.resourceType}.${event.type}`;
}

export function eventSource(event: ResourceEvent): string {
  if (event.repo) return `https://github.com/${event.repo}`;
  return event.source === "github" ? "https://github.com" : CLOUDEVENT_DEFAULT_SOURCE;
}

export function toCloudEvent(event: ResourceEvent): CloudEvent<CloudEventData> {
  const data: CloudEventData = {
    resourceType: event.resourceType,
    resourceId: event.resourceId,
    action: event.type,
    resource: event.data,
  };
  if (event.metadata) data.metadata = event.metadata;
  return {
    specversion: "1.0",
    id: event.id,
    source: eventSource(event),
    type: `${CLOUDEVENT_TYPE_PREFIX}${eventKind(event)}`,
    time: event.timestamp,
    subject: event.subject ?? `${event.resourceType}/${event.resourceId}`,
    datacontenttype: "application/json",
    data,
  };
}
