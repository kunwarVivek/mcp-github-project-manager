import { describe, expect, it, vi } from "vitest";
import { ResourceType } from "../../../../../domain/resource-types";
import type { EventSubscription } from "../../../../../infrastructure/events/EventSubscriptionManager";
import type { ResourceEvent } from "../../../../../infrastructure/events/GitHubWebhookHandler";
import { SseHub } from "../../../../../infrastructure/http/routes/sse-hub";

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

const sub = (id: string, clientId: string): EventSubscription => ({
  id,
  clientId,
  filters: [],
  transport: "sse",
  createdAt: "2026-12-07T10:00:00.000Z",
  active: true,
});

describe("SseHub.broadcast", () => {
  it("writes one frame per connection when several subscriptions of the same client match", () => {
    const hub = new SseHub(logger);
    const write = vi.fn(() => true);
    const other = vi.fn(() => true);
    hub.add({
      id: "c1",
      response: { write } as never,
      clientId: "client-1",
      createdAt: "now",
    });
    hub.add({
      id: "c2",
      response: { write: other } as never,
      clientId: "client-2",
      createdAt: "now",
    });
    const event: ResourceEvent = {
      id: "e1",
      type: "updated",
      resourceType: ResourceType.ISSUE,
      resourceId: "1",
      timestamp: "2026-12-07T10:00:00.000Z",
      data: {},
      source: "api",
    };
    hub.broadcast([sub("s1", "client-1"), sub("s2", "client-1")], event);
    expect(write).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });
});
