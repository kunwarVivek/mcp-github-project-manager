import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ListResult, listResultViolations } from "../../../../../../domain/contract";
import { ResourceType } from "../../../../../../domain/resource-types";
import { EventStore } from "../../../../../../infrastructure/events/EventStore";
import { EventSubscriptionManager } from "../../../../../../infrastructure/events/EventSubscriptionManager";
import type { ResourceEvent } from "../../../../../../infrastructure/events/GitHubWebhookHandler";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeManageEvents } from "../../../../../../infrastructure/tools/compound/tools/manage_events/executor";
import { manageEventsTool } from "../../../../../../infrastructure/tools/compound/tools/manage_events/schema";

const runtime = vi.hoisted(() => ({ store: undefined as unknown, subs: undefined as unknown }));
vi.mock("../../../../../../infrastructure/tools/compound/shared/runtime", () => ({
  getEventStore: () => runtime.store,
  getSubscriptionManager: () => runtime.subs,
}));

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

function event(n: number, over: Partial<ResourceEvent> = {}): ResourceEvent {
  return {
    id: `evt-${String(n).padStart(3, "0")}`,
    type: "updated",
    resourceType: ResourceType.ISSUE,
    resourceId: String(n),
    timestamp: `2026-03-01T10:00:${String(n).padStart(2, "0")}.000Z`,
    data: { n },
    source: "github",
    kind: "issues.labeled",
    subject: `o/r#${n}`,
    ...over,
  };
}

let dir: string;
let store: EventStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "manage-events-"));
  store = new EventStore({ storageDirectory: dir, maxEventsInMemory: 100 }, quietLogger);
  runtime.store = store;
  runtime.subs = new EventSubscriptionManager();
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

type Page = ListResult<Record<string, unknown>>;

const recent = (over: Record<string, unknown> = {}) =>
  executeManageEvents({
    action: "get_recent",
    limit: 50,
    view: "summary",
    ...over,
  } as never) as Promise<Page>;

describe("manage_events get_recent", () => {
  it("pages through every event exactly once, newest first", async () => {
    for (let n = 1; n <= 7; n++) await store.storeEvent(event(n));
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await recent({ limit: 3, cursor });
      expect(listResultViolations(page)).toEqual([]);
      ids.push(...page.items.map((i) => i.id as string));
      cursor = page.pageInfo.nextCursor;
    } while (cursor);

    expect(ids).toEqual(["007", "006", "005", "004", "003", "002", "001"].map((s) => `evt-${s}`));
  });

  it("shows an event published a moment ago", async () => {
    await store.storeEvent(event(1, { kind: "mutation.completed", source: "system" }));

    const page = await recent({ kind: "mutation.completed" });

    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      type: "io.github.mcp-project-manager.mutation.completed",
      subject: "o/r#1",
    });
  });

  it("filters by the resource type the events actually carry", async () => {
    await store.storeEvent(event(1));
    await store.storeEvent(event(2, { resourceType: ResourceType.PULL_REQUEST }));

    const issues = await recent({ resourceType: "issue" });
    const prs = await recent({ resourceType: "pull_request" });

    expect(issues.items.map((i) => i.id)).toEqual(["evt-001"]);
    expect(prs.items.map((i) => i.id)).toEqual(["evt-002"]);
  });

  it("returns CloudEvents in the detail view", async () => {
    await store.storeEvent(event(1));

    const [first] = (await recent({ view: "detail" })).items;

    expect(first).toMatchObject({ specversion: "1.0", data: { resourceType: "issue" } });
  });

  it("rejects a cursor it did not issue", async () => {
    await expect(recent({ cursor: "garbage" })).rejects.toThrow(/Invalid event cursor/);
  });
});

describe("manage_events replay", () => {
  it("returns only events inside the requested time range", async () => {
    for (let n = 1; n <= 6; n++) await store.storeEvent(event(n));

    const page = (await executeManageEvents({
      action: "replay",
      fromTimestamp: "2026-03-01T10:00:02.000Z",
      toTimestamp: "2026-03-01T10:00:04.000Z",
      limit: 100,
      view: "summary",
    } as never)) as Page;

    expect(page.items.map((i) => i.id)).toEqual(["evt-004", "evt-003", "evt-002"]);
    expect(page.pageInfo.hasMore).toBe(false);
  });

  it("pages a range without losing or repeating events", async () => {
    for (let n = 1; n <= 9; n++) await store.storeEvent(event(n));
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (await executeManageEvents({
        action: "replay",
        fromTimestamp: "2026-03-01T10:00:03.000Z",
        limit: 2,
        view: "summary",
        cursor,
      } as never)) as Page;
      ids.push(...page.items.map((i) => i.id as string));
      cursor = page.pageInfo.nextCursor;
    } while (cursor);

    expect(ids).toEqual(["009", "008", "007", "006", "005", "004", "003"].map((s) => `evt-${s}`));
  });
});

describe("manage_events subscribe", () => {
  it("creates a subscription on the shared manager and recommends a valid follow-up", async () => {
    const outcome = (await executeManageEvents({
      action: "subscribe",
      clientId: "c1",
      filters: [{ resourceType: "issue" }],
      transport: "internal",
    } as never)) as {
      ok: boolean;
      data: { subscriptionId: string };
      nextActions: Array<{ tool: string; args: unknown }>;
    };

    expect(outcome.ok).toBe(true);
    expect(
      (runtime.subs as EventSubscriptionManager).getSubscription(outcome.data.subscriptionId)
    ).toMatchObject({ clientId: "c1", transport: "internal" });
    for (const next of outcome.nextActions) {
      expect(manageEventsTool.schema.safeParse(next.args).success).toBe(true);
    }
  });

  it("has no outbound webhook transport: the value and its endpoint are rejected by the schema", () => {
    expect(
      explainInvalidCall(manageEventsTool, {
        action: "subscribe",
        clientId: "c1",
        transport: "webhook",
        endpoint: "https://example.com/hook",
      })
    ).toBeDefined();
    expect(
      explainInvalidCall(manageEventsTool, {
        action: "subscribe",
        clientId: "c1",
        endpoint: "https://example.com/hook",
      })
    ).toMatch(/'endpoint'/);
  });

  it("defaults to SSE, so a default subscription reaches the client's event stream", async () => {
    const args = manageEventsTool.schema.parse({ action: "subscribe", clientId: "stream-client" });
    const outcome = (await executeManageEvents(args)) as { data: { transport: string } };
    expect(outcome.data.transport).toBe("sse");

    const delivered: Array<{ subscriptions: Array<{ clientId: string }> }> = [];
    (runtime.subs as EventSubscriptionManager).on("sseEvent", (e) => delivered.push(e));
    await (runtime.subs as EventSubscriptionManager).notifySubscribers(event(1));

    expect(delivered.map((d) => d.subscriptions.map((s) => s.clientId))).toEqual([
      ["stream-client"],
    ]);
  });
});

describe("manage_events input contract", () => {
  it("rejects the old upper-case resource types and an unknown parameter", () => {
    expect(
      explainInvalidCall(manageEventsTool, { action: "get_recent", resourceType: "ISSUE" })
    ).toBeDefined();
    expect(explainInvalidCall(manageEventsTool, { action: "get_recent", since: "x" })).toMatch(
      /'since'/
    );
    expect(explainInvalidCall(manageEventsTool, { action: "replay" })).toMatch(/fromTimestamp/);
  });
});
