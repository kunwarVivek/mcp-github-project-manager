import { describe, expect, it, vi } from "vitest";
import { ResourceType } from "../../../../../domain/resource-types";
import type { EventStore } from "../../../../../infrastructure/events/EventStore";
import { EventSubscriptionManager } from "../../../../../infrastructure/events/EventSubscriptionManager";
import type { ResourceEvent } from "../../../../../infrastructure/events/GitHubWebhookHandler";
import { eventRoutes } from "../../../../../infrastructure/http/routes/events";
import { SseHub } from "../../../../../infrastructure/http/routes/sse-hub";
import type {
  HttpRouteContext,
  HttpRouteDeps,
} from "../../../../../infrastructure/http/routes/types";

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function makeEvent(n: number, resourceType = ResourceType.ISSUE): ResourceEvent {
  return {
    id: `e${String(n).padStart(4, "0")}`,
    type: "updated",
    resourceType,
    resourceId: String(n),
    timestamp: new Date(Date.UTC(2026, 11, 7, 10, 0, n)).toISOString(),
    data: {},
    source: "api",
  };
}

describe("GET /events/stream with Last-Event-ID", () => {
  it("replays all 150 missed events in order, only those matching the client's subscriptions", async () => {
    const subs = new EventSubscriptionManager(logger);
    subs.subscribe({
      clientId: "c1",
      filters: [{ resourceType: ResourceType.ISSUE }],
      transport: "sse",
    });
    const all = [makeEvent(0)];
    for (let i = 1; i <= 150; i++) all.push(makeEvent(i));
    all.push(makeEvent(151, ResourceType.MILESTONE)); // not subscribed
    const eventStore = {
      getEventsSince: vi.fn(async (id: string, limit = 100) => {
        const at = all.findIndex((e) => e.id === id);
        return all.slice(at + 1, at + 1 + limit);
      }),
    } as unknown as EventStore;
    const sse = new SseHub(logger);
    const [route] = eventRoutes({
      subscriptionManager: subs,
      eventStore,
      sse,
      enableSSE: true,
      logger,
    } as unknown as HttpRouteDeps);
    const frames: string[] = [];
    const res = {
      writeHead: vi.fn(),
      write: (chunk: string) => {
        frames.push(chunk);
        return true;
      },
      end: vi.fn(),
    };
    const ctx = {
      query: new URLSearchParams("clientId=c1"),
      keepOpen: vi.fn(),
    } as unknown as HttpRouteContext;
    const req = { headers: { "last-event-id": "e0000" }, on: vi.fn() };
    await route.handle(req as never, res as never, ctx);
    const ids = frames
      .filter((f) => f.startsWith("event: event\n"))
      .map((f) => /\nid: (.+)\n/.exec(f)?.[1]);
    expect(ids).toEqual(all.slice(1, 151).map((e) => e.id));
  });
});

describe("GET /events/stream replay races", () => {
  function setup(getEventsSince: (id: string, limit?: number) => Promise<ResourceEvent[]>) {
    const subs = new EventSubscriptionManager(logger);
    subs.subscribe({
      clientId: "c1",
      filters: [{ resourceType: ResourceType.ISSUE }],
      transport: "sse",
    });
    const sse = new SseHub(logger);
    const [route] = eventRoutes({
      subscriptionManager: subs,
      eventStore: { getEventsSince } as unknown as EventStore,
      sse,
      enableSSE: true,
      logger,
    } as unknown as HttpRouteDeps);
    const frames: string[] = [];
    const res = {
      writeHead: vi.fn(),
      write: (c: string) => {
        frames.push(c);
        return true;
      },
      end: vi.fn(),
    };
    const ctx = {
      query: new URLSearchParams("clientId=c1"),
      keepOpen: vi.fn(),
    } as unknown as HttpRouteContext;
    const handlers: Record<string, () => void> = {};
    const req = {
      headers: { "last-event-id": "e0000" },
      on: (n: string, h: () => void) => {
        handlers[n] = h;
      },
    };
    const ids = () =>
      frames.filter((f) => f.startsWith("event: event\n")).map((f) => /\nid: (.+)\n/.exec(f)?.[1]);
    return { subs, sse, route, res, ctx, req, handlers, ids };
  }

  it("does not register a client that disconnects during replay", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const t = setup(async () => {
      await gate;
      return [];
    });
    const p = t.route.handle(t.req as never, t.res as never, t.ctx);
    t.handlers.close();
    release();
    await p;
    expect(t.sse.size).toBe(0);
  });

  it("delivers live events once and after the replayed ones", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const stored = [makeEvent(1), makeEvent(2)];
    const t = setup(async (id) => {
      await gate;
      return id === "e0000" ? stored : [];
    });
    const p = t.route.handle(t.req as never, t.res as never, t.ctx);
    const subsFor = t.subs.getSubscriptionsForEvent(makeEvent(3));
    t.sse.broadcast(subsFor, makeEvent(2)); // already stored: replay writes it
    t.sse.broadcast(subsFor, makeEvent(3)); // live only
    release();
    await p;
    expect(t.ids()).toEqual(["e0001", "e0002", "e0003"]);
  });
});

describe("POST /events/subscribe", () => {
  it("answers 400 for malformed filters and stores nothing", async () => {
    const subs = new EventSubscriptionManager(logger);
    const routes = eventRoutes({
      subscriptionManager: subs,
      eventStore: {} as EventStore,
      sse: new SseHub(logger),
      enableSSE: true,
      logger,
    } as unknown as HttpRouteDeps);
    const route = routes.find((r) => r.path === "/events/subscribe");
    for (const filters of [{ x: 1 }, [null], [{ resourceType: "nope" }]]) {
      let status = 0;
      const ctx = {
        readBody: async () => JSON.stringify({ clientId: "c1", filters }),
        json: (s: number) => {
          status = s;
        },
        error: (s: number) => {
          status = s;
        },
      } as unknown as HttpRouteContext;
      await route?.handle({} as never, {} as never, ctx);
      expect(status).toBe(400);
    }
    expect(subs.getStats().totalSubscriptions).toBe(0);
    expect(() => subs.getStats()).not.toThrow();
  });
});
