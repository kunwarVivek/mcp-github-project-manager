import { afterEach, describe, expect, it, vi } from "vitest";
import { ResourceType } from "../../../../domain/resource-types";
import {
  EventSubscriptionManager,
  MAX_SUBSCRIPTIONS_PER_CLIENT,
  SubscriptionLimitError,
} from "../../../../infrastructure/events/EventSubscriptionManager";
import type { ResourceEvent } from "../../../../infrastructure/events/GitHubWebhookHandler";

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const event: ResourceEvent = {
  id: "e1",
  type: "updated",
  resourceType: ResourceType.ISSUE,
  resourceId: "1",
  timestamp: "2026-01-01T00:00:00.000Z",
  data: {},
  source: "api",
};
const sub = (clientId: string, expiresAt?: string) => ({
  clientId,
  filters: [],
  transport: "sse" as const,
  expiresAt,
});

describe("subscription expiry and cap", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("an expired subscription receives nothing, even before the sweep ran", async () => {
    const manager = new EventSubscriptionManager(logger);
    const delivered = vi.fn();
    manager.on("sseEvent", delivered);
    // An offset form that compares wrongly as a string against a UTC ISO timestamp.
    manager.subscribe(sub("expired", new Date(Date.now() - 60_000).toISOString()));
    manager.subscribe(sub("future", new Date(Date.now() + 3_600_000).toISOString()));

    await manager.notifySubscribers(event);

    expect(delivered).toHaveBeenCalledTimes(1);
    expect(
      delivered.mock.calls[0][0].subscriptions.map((s: { clientId: string }) => s.clientId)
    ).toEqual(["future"]);
  });

  it("compares expiresAt as an instant, not as text", () => {
    const manager = new EventSubscriptionManager(logger);
    // 01:00 at +05:00 is 20:00Z the previous day: already past, though it sorts after "2026-01-01T00".
    manager.subscribe(sub("tz", "2000-01-01T01:00:00+05:00"));

    expect(manager.getSubscriptionsForEvent(event)).toEqual([]);
  });

  it("the periodic sweep removes expired subscriptions and keeps live ones", () => {
    vi.useFakeTimers();
    const manager = new EventSubscriptionManager(logger);
    manager.subscribe(sub("soon", new Date(Date.now() + 5_000).toISOString()));
    manager.subscribe(sub("forever"));
    manager.startExpirySweep(1000);

    vi.advanceTimersByTime(6000);

    expect(manager.getClientSubscriptions("soon")).toEqual([]);
    expect(manager.getClientSubscriptions("forever")).toHaveLength(1);
    manager.stopExpirySweep();
  });

  it("refuses a subscription beyond the per-client cap, but not for other clients", () => {
    const manager = new EventSubscriptionManager(logger);
    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_CLIENT; i++) manager.subscribe(sub("busy"));

    expect(() => manager.subscribe(sub("busy"))).toThrow(SubscriptionLimitError);
    expect(() => manager.subscribe(sub("other"))).not.toThrow();
  });

  it("an expired subscription does not count against the cap", () => {
    const manager = new EventSubscriptionManager(logger);
    const past = new Date(Date.now() - 1000).toISOString();
    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_CLIENT; i++) manager.subscribe(sub("busy", past));

    expect(() => manager.subscribe(sub("busy"))).not.toThrow();
  });
});
