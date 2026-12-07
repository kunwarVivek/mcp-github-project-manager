import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ResourceType } from "../../../../domain/resource-types";
import { EventStore } from "../../../../infrastructure/events/EventStore";
import type { ResourceEvent } from "../../../../infrastructure/events/GitHubWebhookHandler";

const logger = { debug() {}, info() {}, warn() {}, error() {} };

function event(n: number): ResourceEvent {
  return {
    id: `evt-${String(n).padStart(5, "0")}`,
    type: "updated",
    resourceType: ResourceType.ISSUE,
    resourceId: `o/r#${n}`,
    timestamp: new Date(Date.UTC(2026, 2, 1, 10, 0, 0, n)).toISOString(),
    data: { n },
    source: "github",
  };
}

describe("EventStore durability", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "events-append-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** A fresh store on the same directory: nothing in memory, everything from disk. */
  const reopen = () => new EventStore({ storageDirectory: dir, maxEventsInMemory: 10 }, logger);

  it("keeps all 50 events when 50 writers store at once (no lost update)", async () => {
    const store = new EventStore({ storageDirectory: dir, maxEventsInMemory: 10 }, logger);
    await Promise.all(Array.from({ length: 50 }, (_, n) => store.storeEvent(event(n))));

    const ids = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await reopen().getEventsPage({ limit: 1000, cursor });
      for (const e of page.events) ids.add(e.id);
      cursor = page.nextCursor;
    } while (cursor);

    expect(ids.size).toBe(50);
  });

  it("writes a busy day to one rolling file, not one file per event", async () => {
    const store = new EventStore({ storageDirectory: dir, maxEventsInMemory: 10 }, logger);
    for (let n = 0; n < 120; n++) await store.storeEvent(event(n));
    await store.storeEvents([event(200), event(201)]);

    const files = (await fs.readdir(dir)).filter((f) => f.startsWith("events-"));
    expect(files).toHaveLength(1);
    expect((await store.getStats()).eventsOnDisk).toBe(122);
  });

  it("stores a redelivered event once", async () => {
    const store = new EventStore({ storageDirectory: dir, maxEventsInMemory: 10 }, logger);
    await store.storeEvent(event(1));
    await store.storeEvents([event(1), event(1)]);

    expect((await store.getStats()).eventsOnDisk).toBe(1);
  });

  it("still reads event files written by the previous one-file-per-event layout", async () => {
    await fs.writeFile(
      path.join(dir, "events-2026-02-01-0000.json"),
      JSON.stringify([event(7), event(8)])
    );
    const page = await reopen().getEventsPage({ limit: 10 });

    expect(page.events.map((e) => e.id)).toEqual(["evt-00008", "evt-00007"]);
  });

  it("survives a torn last line without losing the events before it", async () => {
    const store = new EventStore({ storageDirectory: dir, maxEventsInMemory: 10 }, logger);
    await store.storeEvents([event(1), event(2)]);
    const [file] = await fs.readdir(dir);
    await fs.appendFile(path.join(dir, file), '{"id":"evt-torn","type":');

    const page = await reopen().getEventsPage({ limit: 10 });
    expect(page.events.map((e) => e.id)).toEqual(["evt-00002", "evt-00001"]);
  });

  it("does not remember an event whose write failed, so a retry stores it", async () => {
    const store = new EventStore({ storageDirectory: dir, maxEventsInMemory: 10 }, logger);
    await store.storeEvent(event(1)); // creates the directory
    await fs.rm(dir, { recursive: true, force: true });
    await fs.writeFile(dir, "not a directory"); // appends now fail

    await expect(store.storeEvent(event(2))).rejects.toThrow();

    await fs.rm(dir, { force: true });
    await fs.mkdir(dir);
    await store.storeEvent(event(2));
    expect((await reopen().getEventsPage({ limit: 10 })).events.map((e) => e.id)).toEqual([
      "evt-00002",
    ]);
  });
});
