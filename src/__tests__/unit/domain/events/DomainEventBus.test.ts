import { vi } from "vitest";
import { DomainEventBus } from "../../../../domain/events/DomainEventBus";
import { PoolWebhookSignalEvent } from "../../../../domain/events/PoolEvents";

const signal = () =>
  PoolWebhookSignalEvent.create({
    signal: "pr_merged",
    repository: "o/r",
    prNumbers: [7],
    issueNumbers: [3],
  });

describe("DomainEventBus", () => {
  let eventBus: DomainEventBus;

  beforeEach(() => {
    DomainEventBus.resetInstance();
    eventBus = DomainEventBus.getInstance();
  });

  it("returns the same instance", () => {
    expect(DomainEventBus.getInstance()).toBe(eventBus);
  });

  describe("publishing", () => {
    it("delivers an event to wildcard subscribers", () => {
      const handler = vi.fn();
      eventBus.subscribeToAll(handler);
      const event = signal();
      eventBus.publish(event);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith(event);
    });

    it("stops delivering after unsubscribe", () => {
      const handler = vi.fn();
      const off = eventBus.subscribeToAll(handler);
      off();
      eventBus.publish(signal());
      expect(handler).not.toHaveBeenCalled();
    });

    it("runs handlers in priority order", () => {
      const callOrder: number[] = [];
      eventBus.subscribeToAll(() => callOrder.push(2), { priority: 2 });
      eventBus.subscribeToAll(() => callOrder.push(1), { priority: 1 });
      eventBus.subscribeToAll(() => callOrder.push(3), { priority: 3 });
      eventBus.publish(signal());
      expect(callOrder).toEqual([1, 2, 3]);
    });

    it("isolates a failing handler from the others", () => {
      const reporter = vi.fn();
      eventBus.setErrorReporter(reporter);
      const survivor = vi.fn();
      eventBus.subscribeToAll(
        () => {
          throw new Error("Handler error");
        },
        { priority: 1 }
      );
      eventBus.subscribeToAll(survivor, { priority: 2 });
      expect(() => eventBus.publish(signal())).not.toThrow();
      expect(survivor).toHaveBeenCalledTimes(1);
      expect(reporter).toHaveBeenCalledTimes(1);
    });

    it("stays silent for a failing handler with catchErrors", () => {
      const reporter = vi.fn();
      eventBus.setErrorReporter(reporter);
      eventBus.subscribeToAll(
        () => {
          throw new Error("Handler error");
        },
        { catchErrors: true }
      );
      expect(() => eventBus.publish(signal())).not.toThrow();
      expect(reporter).not.toHaveBeenCalled();
    });
  });

  describe("by-name async subscriptions", () => {
    it("delivers only events of the named type", async () => {
      const hit = vi.fn().mockResolvedValue(undefined);
      const miss = vi.fn().mockResolvedValue(undefined);
      eventBus.subscribeByNameAsync("PoolWebhookSignal", hit);
      eventBus.subscribeByNameAsync("AgentRegistered", miss);
      await eventBus.publishAsync(signal());
      expect(hit).toHaveBeenCalledTimes(1);
      expect(miss).not.toHaveBeenCalled();
    });

    it("does not throw for an async handler failure when catchErrors is set", async () => {
      eventBus.subscribeByNameAsync(
        "PoolWebhookSignal",
        async () => {
          throw new Error("Async error");
        },
        { catchErrors: true }
      );
      await expect(eventBus.publishAsync(signal())).resolves.toBeUndefined();
    });
  });
});
