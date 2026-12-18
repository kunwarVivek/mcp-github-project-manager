import { EventType } from "@ag-ui/core";
import { EventEncoder } from "@ag-ui/encoder";
import nock from "nock";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { applyJsonPatch, type JsonValue } from "../../../../domain/dashboard/json-patch";
import type { DashboardState } from "../../../../domain/dashboard/state";
import { ResourceType } from "../../../../domain/resource-types";
import type { EventStore } from "../../../../infrastructure/events/EventStore";
import { EventSubscriptionManager } from "../../../../infrastructure/events/EventSubscriptionManager";
import type { GitHubWebhookHandler } from "../../../../infrastructure/events/GitHubWebhookHandler";
import { ProjectScopeGuard } from "../../../../infrastructure/github/ProjectScopeGuard";
import type {
  InboundAuthenticator,
  InboundAuthResult,
} from "../../../../infrastructure/http/auth/InboundAuthenticator";
import { HttpServer } from "../../../../infrastructure/http/HttpServer";
import {
  type AguiConfig,
  AguiConnection,
  AguiHub,
} from "../../../../infrastructure/http/routes/agui-hub";
import type { ILogger } from "../../../../infrastructure/logger/index";
import type { SecurityAuditLog } from "../../../../infrastructure/observability/SecurityAuditLog";
import type { DashboardStateSource } from "../../../../services/dashboard/DashboardStateService";

class StubAuthenticator implements InboundAuthenticator {
  async authenticate(header: string | undefined): Promise<InboundAuthResult> {
    if (header === "Bearer good") return { ok: true, method: "shared-bearer", subject: "ui" };
    return { ok: false, status: 401, reason: "bad_token", error: "invalid_token" };
  }
}

const logger: ILogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function dashboardState(usedTokens: number, warnings: string[] = []): DashboardState {
  return {
    projectId: "P1",
    role: "pm",
    asOf: new Date(1_800_000_000_000 + usedTokens).toISOString(),
    attention: {
      items: [],
      pageInfo: { hasMore: false },
      snapshot: { truncated: false, truncationNotes: [] },
      suppressed: { count: 0, byType: {} },
      warnings,
    },
    fleet: {
      budget: {
        totalTokens: 100,
        usedTokens,
        usagePercent: usedTokens,
        warning: 0,
        exhausted: 0,
        owners: [],
      },
      swarm: {
        agentsTotal: 1,
        healthy: 1,
        fleet: { exhausted: 0, stale: 0, blocked: 0, working: 0, idle: 1, offline: 0 },
        groups: [],
        attention: {
          items: [],
          total: 0,
          pageInfo: { hasMore: false },
          truncated: false,
          view: "summary",
        },
        reviewQueue: { depth: 0, items: [] },
        unclaimedReady: 0,
      },
    },
    sprint: null,
    errors: {},
  };
}

/** Parses an SSE response body into AG-UI events, remembering keep-alive comments. */
class EventReader {
  private buffer = "";
  private readonly decoder = new TextDecoder();
  comments = 0;
  ended = false;
  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  /** Closes the connection from the client side. */
  cancel(): Promise<void> {
    return this.reader.cancel();
  }

  async next(): Promise<Record<string, unknown> | undefined> {
    for (;;) {
      const split = this.buffer.indexOf("\n\n");
      if (split >= 0) {
        const frame = this.buffer.slice(0, split);
        this.buffer = this.buffer.slice(split + 2);
        if (frame.startsWith(":")) {
          this.comments++;
          continue;
        }
        return JSON.parse(frame.replace(/^data: /, ""));
      }
      const { done, value } = await this.reader.read();
      if (done) {
        this.ended = true;
        return undefined;
      }
      this.buffer += this.decoder.decode(value, { stream: true });
    }
  }
}

describe("POST /agui", () => {
  const servers: HttpServer[] = [];
  const aborts: AbortController[] = [];

  beforeAll(() => {
    nock.enableNetConnect((host) => host.startsWith("127.0.0.1:") || host.startsWith("localhost:"));
  });
  afterAll(() => {
    nock.disableNetConnect();
  });
  afterEach(async () => {
    for (const a of aborts.splice(0)) a.abort();
    for (const s of servers.splice(0)) await s.stop();
  });

  async function start(
    source: DashboardStateSource,
    config: Partial<AguiConfig> = {},
    subscriptions = new EventSubscriptionManager(logger),
    timeout?: number
  ) {
    const server = new HttpServer(
      {} as unknown as GitHubWebhookHandler,
      subscriptions,
      { getStats: vi.fn(async () => ({})) } as unknown as EventStore,
      {
        port: 0,
        enableSSE: false,
        trustedProxies: [],
        allowedOrigins: "",
        credentialsConfigured: false,
        ...(timeout === undefined ? {} : { timeout }),
        agui: {
          source,
          debounceMs: 10,
          refreshMs: 0,
          keepAliveMs: 15,
          maxQueue: 50,
          ...config,
        },
      },
      logger,
      { record: vi.fn() } as unknown as SecurityAuditLog,
      new StubAuthenticator()
    );
    await server.start();
    servers.push(server);
    return { url: `http://127.0.0.1:${server.getStatus().port}/agui`, subscriptions, server };
  }

  const input = (forwardedProps: unknown = { role: "pm", projectId: "P1" }) =>
    JSON.stringify({
      threadId: "t1",
      runId: "r1",
      state: {},
      messages: [],
      tools: [],
      context: [],
      forwardedProps,
    });

  async function open(url: string, body = input()): Promise<EventReader> {
    const abort = new AbortController();
    aborts.push(abort);
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: "Bearer good", "Content-Type": "application/json" },
      body,
      signal: abort.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    return new EventReader((res.body as ReadableStream<Uint8Array>).getReader());
  }

  /** A mutable source whose compute calls are counted. */
  function source(initial: DashboardState) {
    const box = { state: initial, calls: 0 };
    const impl: DashboardStateSource = {
      compute: vi.fn(async () => {
        box.calls++;
        return structuredClone(box.state);
      }),
    };
    return { box, impl };
  }

  const publish = (subs: EventSubscriptionManager, id: string) =>
    subs.notifySubscribers({
      id,
      type: "updated",
      resourceType: ResourceType.ISSUE,
      resourceId: "42",
      timestamp: "2026-12-07T10:00:00.000Z",
      data: { n: id },
      source: "api",
      kind: "mutation.completed",
    });

  it("answers 403 PROJECT_NOT_ALLOWED, without opening a stream or computing state, for a foreign project", async () => {
    const { impl } = source(dashboardState(1));
    const projectScope = new ProjectScopeGuard({
      lookupOwner: async (id) => (id === "P_evil" ? "evil" : "me"),
      configuredOwner: () => "me",
      allowList: () => [],
    });
    const { url } = await start(impl, { projectScope });

    const refused = await fetch(url, {
      method: "POST",
      headers: { Authorization: "Bearer good", "Content-Type": "application/json" },
      body: input({ role: "pm", projectId: "P_evil" }),
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "PROJECT_NOT_ALLOWED" });
    expect(impl.compute).not.toHaveBeenCalled();

    const reader = await open(url, input({ role: "pm", projectId: "P1" }));
    expect((await reader.next())?.type).toBe(EventType.RUN_STARTED);
  });

  it("opens with RUN_STARTED then a STATE_SNAPSHOT of the role's dashboard state", async () => {
    const { impl, box } = source(dashboardState(10));
    const { url } = await start(impl);
    const events = await open(url);
    expect(await events.next()).toEqual({ type: "RUN_STARTED", threadId: "t1", runId: "r1" });
    const snapshot = await events.next();
    expect(snapshot).toMatchObject({ type: "STATE_SNAPSHOT", snapshot: box.state });
    expect(impl.compute).toHaveBeenCalledWith("P1", "pm");
  });

  it("sends the domain event and a STATE_DELTA that applies cleanly to the snapshot", async () => {
    const { impl, box } = source(dashboardState(10));
    const { url, subscriptions } = await start(impl);
    const events = await open(url);
    await events.next();
    const snapshot = (await events.next()) as { snapshot: DashboardState };

    box.state = dashboardState(95, ["budget nearly spent"]);
    await publish(subscriptions, "evt-1");

    const custom = (await events.next()) as {
      type: string;
      name: string;
      value: Record<string, unknown>;
    };
    expect(custom).toMatchObject({ type: "CUSTOM", name: "domain_event" });
    expect(custom.value).toMatchObject({
      specversion: "1.0",
      id: "evt-1",
      type: "io.github.mcp-project-manager.mutation.completed",
    });
    const delta = (await events.next()) as { type: string; delta: never[] };
    expect(delta.type).toBe("STATE_DELTA");
    const patched = applyJsonPatch(snapshot.snapshot as unknown as JsonValue, delta.delta);
    expect(patched).toEqual(box.state);
  });

  it("recomputes from a fresh read after a mutation event instead of the memoized snapshot", async () => {
    // Stands in for ProjectSnapshotService: compute serves the memoized state until invalidated.
    const box = { github: dashboardState(10), memo: dashboardState(10) };
    const invalidated: string[] = [];
    const impl: DashboardStateSource = {
      compute: vi.fn(async () => structuredClone(box.memo)),
      invalidate: (projectId) => {
        invalidated.push(projectId);
        box.memo = box.github;
      },
    };
    const { url, subscriptions } = await start(impl);
    const events = await open(url);
    await events.next();
    await events.next();

    box.github = dashboardState(95); // the mutation landed on GitHub; the memo still says 10
    await publish(subscriptions, "evt-fresh");

    expect(((await events.next()) as { type: string }).type).toBe("CUSTOM");
    const delta = (await events.next()) as { type: string };
    expect(delta.type).toBe("STATE_DELTA");
    expect(invalidated).toEqual(["P1"]);
  });

  it("stays silent when a domain event changes nothing visible, then reports only the real change", async () => {
    const { impl, box } = source(dashboardState(10));
    const { url, subscriptions } = await start(impl);
    const events = await open(url);
    await events.next();
    await events.next();

    await publish(subscriptions, "noise");
    expect(((await events.next()) as { type: string }).type).toBe("CUSTOM");
    await vi.waitFor(() => expect(box.calls).toBe(2)); // recomputed, found no change

    box.state = dashboardState(11);
    await publish(subscriptions, "real");
    const afterNoise = (await events.next()) as { type: string; value: { id: string } };
    expect(afterNoise.value.id).toBe("real");
    expect(((await events.next()) as { type: string }).type).toBe("STATE_DELTA");
  });

  it("computes once for a burst of events and for every viewer of the same role and project", async () => {
    const { impl, box } = source(dashboardState(10));
    const { url, subscriptions } = await start(impl);
    const a = await open(url);
    const b = await open(url);
    for (const r of [a, b]) {
      await r.next();
      await r.next();
    }
    expect(box.calls).toBe(1); // second viewer joined the shared channel

    box.state = dashboardState(50);
    await Promise.all([1, 2, 3, 4, 5].map((i) => publish(subscriptions, `burst-${i}`)));
    for (const r of [a, b]) {
      const types: string[] = [];
      for (let i = 0; i < 6; i++) types.push(((await r.next()) as { type: string }).type);
      expect(types).toEqual(["CUSTOM", "CUSTOM", "CUSTOM", "CUSTOM", "CUSTOM", "STATE_DELTA"]);
    }
    expect(box.calls).toBe(2); // one recomputation for five events
  });

  it("gives different roles their own state", async () => {
    const compute = vi.fn(async (projectId: string, role: DashboardState["role"]) => ({
      ...dashboardState(1),
      projectId,
      role,
    }));
    const { url } = await start({ compute });
    const pm = await open(url, input({ role: "pm", projectId: "P1" }));
    const exec = await open(url, input({ role: "exec", projectId: "P2" }));
    await pm.next();
    await exec.next();
    expect(await pm.next()).toMatchObject({ snapshot: { role: "pm", projectId: "P1" } });
    expect(await exec.next()).toMatchObject({ snapshot: { role: "exec", projectId: "P2" } });
  });

  it("releases the event subscription when the last viewer disconnects", async () => {
    const { impl } = source(dashboardState(10));
    const subscriptions = new EventSubscriptionManager(logger);
    const { url } = await start(impl, {}, subscriptions);
    const listenersBefore = subscriptions.listenerCount("sseEvent");
    const abort = new AbortController();
    aborts.push(abort);
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: "Bearer good" },
      body: input(),
      signal: abort.signal,
    });
    const events = new EventReader((res.body as ReadableStream<Uint8Array>).getReader());
    await events.next();
    await events.next();
    expect(subscriptions.getStats().totalSubscriptions).toBe(1);
    expect(subscriptions.listenerCount("sseEvent")).toBe(listenersBefore + 1);

    abort.abort();
    await vi.waitFor(() => {
      expect(subscriptions.getStats().totalSubscriptions).toBe(0);
      expect(subscriptions.listenerCount("sseEvent")).toBe(listenersBefore);
    });
  });

  it("sends keep-alive comments on an idle stream", async () => {
    const { impl } = source(dashboardState(10));
    const { url } = await start(impl, { keepAliveMs: 10 });
    const events = await open(url);
    await events.next();
    await events.next();
    const pending = events.next();
    await vi.waitFor(() => expect(events.comments).toBeGreaterThan(0), { timeout: 2000 });
    pending.catch(() => undefined); // the abort in afterEach ends this read
  });

  it("keeps a quiet stream open past the server's socket timeout", async () => {
    const { impl, box } = source(dashboardState(10));
    const { url, subscriptions } = await start(impl, { keepAliveMs: 5000 }, undefined, 100);
    const events = await open(url);
    await events.next();
    await events.next();
    await new Promise((r) => setTimeout(r, 400)); // 4x the socket timeout, no traffic

    box.state = dashboardState(12);
    await publish(subscriptions, "late");
    expect(await events.next()).toMatchObject({ type: "CUSTOM" });
    expect(((await events.next()) as { type: string }).type).toBe("STATE_DELTA");
  });

  it("finishes the run with RUN_FINISHED when the server stops", async () => {
    const { impl } = source(dashboardState(10));
    const { url, server } = await start(impl);
    const events = await open(url);
    await events.next();
    await events.next();
    const stopping = server.stop();
    expect(await events.next()).toEqual({ type: "RUN_FINISHED", threadId: "t1", runId: "r1" });
    expect(await events.next()).toBeUndefined();
    await stopping;
  });

  it("answers RUN_ERROR when the first state cannot be computed", async () => {
    const { url } = await start({
      compute: vi.fn(async () => {
        throw new Error("GitHub unavailable");
      }),
    });
    const events = await open(url);
    expect((await events.next()) as { type: string }).toMatchObject({ type: "RUN_STARTED" });
    expect(await events.next()).toMatchObject({
      type: "RUN_ERROR",
      message: "GitHub unavailable",
    });
    expect(await events.next()).toBeUndefined();
  });

  it("recovers: a later viewer retries after a failed first computation", async () => {
    const compute = vi
      .fn<DashboardStateSource["compute"]>()
      .mockRejectedValueOnce(new Error("blip"))
      .mockResolvedValue(dashboardState(5));
    const { url } = await start({ compute });
    const first = await open(url);
    await first.next();
    expect(await first.next()).toMatchObject({ type: "RUN_ERROR" });
    const second = await open(url);
    await second.next();
    expect(await second.next()).toMatchObject({ type: "STATE_SNAPSHOT" });
  });

  describe("request validation", () => {
    const post = (url: string, body: string, auth = "Bearer good") =>
      fetch(url, { method: "POST", headers: { Authorization: auth }, body });

    it("rejects an unauthenticated caller with 401 and never computes state", async () => {
      const { impl } = source(dashboardState(1));
      const { url } = await start(impl);
      expect((await post(url, input(), "")).status).toBe(401);
      expect((await post(url, input(), "Bearer bad")).status).toBe(401);
      expect(impl.compute).not.toHaveBeenCalled();
    });

    it("rejects a body that is not a RunAgentInput with 400", async () => {
      const { impl } = source(dashboardState(1));
      const { url } = await start(impl);
      for (const body of ["not json", "{}", JSON.stringify({ threadId: "t" })]) {
        const res = await post(url, body);
        expect(res.status).toBe(400);
        expect(((await res.json()) as { error: string }).error).toBeTruthy();
      }
      expect(impl.compute).not.toHaveBeenCalled();
    });

    it("requires a valid role and a project", async () => {
      const { impl } = source(dashboardState(1));
      const { url } = await start(impl);
      expect((await post(url, input({ projectId: "P1" }))).status).toBe(400);
      expect((await post(url, input({ role: "wizard", projectId: "P1" }))).status).toBe(400);
      expect((await post(url, input(null))).status).toBe(400);
      const noProject = await post(url, input({ role: "pm" }));
      expect(noProject.status).toBe(400);
      expect(((await noProject.json()) as { error: string }).error).toContain("projectId");
    });

    it("falls back to the configured default project", async () => {
      const { impl } = source(dashboardState(1));
      const { url } = await start(impl, { defaultProjectId: "PDEFAULT" });
      const events = await open(url, input({ role: "pm" }));
      await events.next();
      await events.next();
      expect(impl.compute).toHaveBeenCalledWith("PDEFAULT", "pm");
    });

    it("is not mounted when AG-UI is not configured", async () => {
      const server = new HttpServer(
        {} as unknown as GitHubWebhookHandler,
        new EventSubscriptionManager(logger),
        { getStats: vi.fn(async () => ({})) } as unknown as EventStore,
        { port: 0, enableSSE: false, allowedOrigins: "", credentialsConfigured: false },
        logger,
        { record: vi.fn() } as unknown as SecurityAuditLog,
        new StubAuthenticator()
      );
      await server.start();
      servers.push(server);
      const res = await post(`http://127.0.0.1:${server.getStatus().port}/agui`, input());
      expect(res.status).toBe(404);
    });
  });
});

describe("AguiConnection backpressure", () => {
  function fakeResponse() {
    const written: string[] = [];
    let drain: (() => void) | undefined;
    const res = {
      accepting: false,
      writableEnded: false,
      destroyed: false,
      write(chunk: string): boolean {
        written.push(chunk);
        return res.accepting;
      },
      end(): void {
        res.writableEnded = true;
      },
      once(_event: "drain", listener: () => void): void {
        drain = listener;
      },
    };
    return {
      res,
      written,
      flush: () => {
        res.accepting = true;
        drain?.();
      },
    };
  }
  const encoder = new EventEncoder();
  const delta = (n: number) => ({
    type: EventType.STATE_DELTA,
    delta: [{ op: "replace", path: "/n", value: n }],
  });

  it("replaces an overflowing queue with one fresh snapshot instead of growing without bound", () => {
    const { res, written, flush } = fakeResponse();
    const current = dashboardState(99);
    const connection = new AguiConnection(res, encoder, 3, () => current, {
      threadId: "t",
      runId: "r",
    });

    connection.send(delta(0)); // socket full: written, then blocked
    for (let i = 1; i <= 10; i++) connection.send(delta(i)); // 3 queued, the rest overflow
    expect(written).toHaveLength(1);

    flush();
    expect(written).toHaveLength(2);
    expect(written[1]).toContain("STATE_SNAPSHOT");
    expect(written[1]).toContain('"usedTokens":99');
    // no stale delta follows the resync
    connection.send(delta(11));
    expect(written.slice(2).join("")).toContain('"value":11');
    expect(written.slice(2).join("")).not.toContain('"value":5');
  });

  it("delivers queued events in order once the socket drains, when the queue did not overflow", () => {
    const { res, written, flush } = fakeResponse();
    const connection = new AguiConnection(res, encoder, 10, () => undefined, {
      threadId: "t",
      runId: "r",
    });
    connection.send(delta(0));
    connection.send(delta(1));
    connection.send(delta(2));
    flush();
    expect(written.map((w) => /"value":(\d)/.exec(w)?.[1])).toEqual(["0", "1", "2"]);
  });

  it("ends with RUN_FINISHED carrying the run ids and ignores later sends", () => {
    const { res, written } = fakeResponse();
    const connection = new AguiConnection(res, encoder, 10, () => undefined, {
      threadId: "t9",
      runId: "r9",
    });
    connection.end(connection.runFinished());
    connection.send(delta(1));
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('"RUN_FINISHED"');
    expect(written[0]).toContain('"threadId":"t9"');
    expect(res.writableEnded).toBe(true);
  });
});

describe("AguiHub channel sharing", () => {
  const encoder = new EventEncoder();
  function viewer() {
    const written: string[] = [];
    const res = {
      writableEnded: false,
      destroyed: false,
      write: (chunk: string) => {
        written.push(chunk);
        return true;
      },
      end: () => {
        res.writableEnded = true;
      },
      once: () => undefined,
    };
    const connection = new AguiConnection(res, encoder, 10, () => undefined, {
      threadId: "t",
      runId: "r",
    });
    return { connection, written };
  }

  it("keeps serving the remaining viewer when one leaves, and drops the subscription with the last", async () => {
    const subscriptions = new EventSubscriptionManager(logger);
    let used = 10;
    const hub = new AguiHub(
      {
        source: { compute: vi.fn(async () => dashboardState(used)) },
        debounceMs: 5,
        refreshMs: 0,
        keepAliveMs: 1000,
        maxQueue: 10,
      },
      subscriptions,
      logger
    );
    const a = viewer();
    const b = viewer();
    const sessionA = await hub.join("P1", "pm");
    sessionA.connect(a.connection);
    const sessionB = await hub.join("P1", "pm");
    sessionB.connect(b.connection);
    expect(hub.stats).toEqual({ channels: 1, connections: 2 });

    sessionA.leave();
    expect(hub.stats).toEqual({ channels: 1, connections: 1 });
    expect(subscriptions.getStats().totalSubscriptions).toBe(1);

    used = 60;
    await subscriptions.notifySubscribers({
      id: "e1",
      type: "updated",
      resourceType: ResourceType.ISSUE,
      resourceId: "1",
      timestamp: "2026-12-07T10:00:00.000Z",
      data: {},
      source: "api",
      kind: "mutation.completed",
    });
    await vi.waitFor(() => expect(b.written.join("")).toContain("STATE_DELTA"));
    expect(a.written).toEqual([]); // the viewer that left receives nothing

    sessionB.leave();
    sessionB.leave(); // idempotent
    expect(hub.stats).toEqual({ channels: 0, connections: 0 });
    expect(subscriptions.getStats().totalSubscriptions).toBe(0);
  });

  it("a viewer joining after a delta gets the current state, not the first snapshot", async () => {
    const subscriptions = new EventSubscriptionManager(logger);
    let used = 10;
    const hub = new AguiHub(
      {
        source: { compute: vi.fn(async () => dashboardState(used)) },
        debounceMs: 5,
        refreshMs: 0,
        keepAliveMs: 1000,
        maxQueue: 10,
      },
      subscriptions,
      logger
    );
    const a = viewer();
    const sessionA = await hub.join("P1", "pm");
    sessionA.connect(a.connection);
    used = 60;
    await subscriptions.notifySubscribers({
      id: "e1",
      type: "updated",
      resourceType: ResourceType.ISSUE,
      resourceId: "1",
      timestamp: "2026-12-07T10:00:00.000Z",
      data: {},
      source: "api",
      kind: "mutation.completed",
    });
    await vi.waitFor(() => expect(a.written.join("")).toContain("STATE_DELTA"));
    const sessionB = await hub.join("P1", "pm");
    expect(sessionB.state).toEqual(dashboardState(60));
    sessionA.leave();
    sessionB.leave();
  });

  it("does not leave a channel behind when the first computation fails", async () => {
    const subscriptions = new EventSubscriptionManager(logger);
    const hub = new AguiHub(
      {
        source: {
          compute: vi.fn(async () => {
            throw new Error("down");
          }),
        },
        debounceMs: 5,
        refreshMs: 0,
        keepAliveMs: 1000,
        maxQueue: 10,
      },
      subscriptions,
      logger
    );
    await expect(hub.join("P1", "pm")).rejects.toThrow("down");
    expect(hub.stats).toEqual({ channels: 0, connections: 0 });
    expect(subscriptions.getStats().totalSubscriptions).toBe(0);
  });
});
