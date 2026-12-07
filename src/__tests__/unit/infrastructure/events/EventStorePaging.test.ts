import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ResourceType } from "../../../../domain/resource-types";
import { EventStore, InvalidEventCursorError } from "../../../../infrastructure/events/EventStore";
import type { ResourceEvent } from "../../../../infrastructure/events/GitHubWebhookHandler";

const logger = { debug() {}, info() {}, warn() {}, error() {} };

function event(n: number, over: Partial<ResourceEvent> = {}): ResourceEvent {
  // Pairs of events share a timestamp: paging must not lose or repeat ties.
  const second = String(Math.floor(n / 2)).padStart(2, "0");
  return {
    id: `evt-${String(n).padStart(3, "0")}`,
    type: "updated",
    resourceType: ResourceType.ISSUE,
    resourceId: String(n),
    timestamp: `2026-03-01T10:00:${second}.000Z`,
    data: {},
    source: "github",
    ...over,
  };
}

describe("EventStore.getEventsPage", () => {
  let dir: string;
  let store: EventStore;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "events-page-"));
    // Memory holds only 5, so most history must come from disk.
    store = new EventStore({ storageDirectory: dir, maxEventsInMemory: 5 }, logger);
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function walk(
    query: Parameters<EventStore["getEventsPage"]>[0] = {},
    onPage?: () => Promise<void>
  ): Promise<string[]> {
    const ids: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await store.getEventsPage({ ...query, limit: 3, cursor });
      ids.push(...page.events.map((e) => e.id));
      cursor = page.nextCursor;
      if (onPage && pages === 0) await onPage();
      pages++;
    } while (cursor && pages < 50);
    return ids;
  }

  it("returns every event exactly once, newest first, across memory and disk", async () => {
    for (let n = 0; n < 12; n++) await store.storeEvent(event(n));
    const ids = await walk();
    expect(ids).toHaveLength(12);
    expect(new Set(ids).size).toBe(12);
    expect(ids).toEqual(
      Array.from({ length: 12 }, (_, i) => `evt-${String(11 - i).padStart(3, "0")}`)
    );
  });

  it("is unaffected by events arriving mid-walk", async () => {
    for (let n = 0; n < 10; n++) await store.storeEvent(event(n));
    const ids = await walk({}, async () => {
      await store.storeEvent(event(50)); // newer than everything the first page returned
    });
    expect(ids).toEqual(
      Array.from({ length: 10 }, (_, i) => `evt-${String(9 - i).padStart(3, "0")}`)
    );
  });

  it("omits nextCursor on the last page", async () => {
    for (let n = 0; n < 3; n++) await store.storeEvent(event(n));
    const page = await store.getEventsPage({ limit: 3 });
    expect(page.events).toHaveLength(3);
    expect(page.nextCursor).toBeUndefined();
  });

  it("applies filters while paging", async () => {
    for (let n = 0; n < 9; n++) {
      await store.storeEvent(event(n, n % 3 === 0 ? { kind: "check_run.completed" } : {}));
    }
    const ids = await walk({ kind: "check_run.completed" });
    expect(ids).toEqual(["evt-006", "evt-003", "evt-000"]);
  });

  it("rejects a cursor it did not issue", async () => {
    await expect(store.getEventsPage({ cursor: "not-a-cursor" })).rejects.toBeInstanceOf(
      InvalidEventCursorError
    );
  });

  it("resumes an SSE stream after Last-Event-ID, oldest first, without repeats", async () => {
    for (let n = 0; n < 8; n++) await store.storeEvent(event(n));
    const missed = await store.getEventsSince("evt-004");
    expect(missed.map((e) => e.id)).toEqual(["evt-005", "evt-006", "evt-007"]);
    await expect(store.getEventsSince("evt-unknown")).resolves.toEqual([]);
  });
});
