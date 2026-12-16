import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResourceType } from "../../../../domain/resource-types";
import { EventStore } from "../../../../infrastructure/events/EventStore";
import type { ResourceEvent } from "../../../../infrastructure/events/GitHubWebhookHandler";

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function event(id: string, timestamp = new Date().toISOString()): ResourceEvent {
  return {
    id,
    type: "updated",
    resourceType: ResourceType.ISSUE,
    resourceId: "1",
    timestamp,
    data: {},
    source: "api",
  };
}

describe("EventStore while serving", () => {
  let dir: string;
  let store: EventStore;

  beforeEach(async () => {
    vi.clearAllMocks();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "event-store-life-"));
    store = new EventStore({ storageDirectory: dir, retentionDays: 7 }, logger);
  });
  afterEach(async () => {
    store.stopRetention();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("prunes files past EVENT_RETENTION_DAYS on a timer, without a restart", async () => {
    const old = path.join(dir, "events-2000-01-01.jsonl");
    await fs.writeFile(old, `${JSON.stringify(event("old", "2000-01-01T00:00:00.000Z"))}\n`);
    const recent = path.join(dir, `events-${new Date().toISOString().slice(0, 10)}.jsonl`);
    await fs.writeFile(recent, `${JSON.stringify(event("recent"))}\n`);

    store.startRetention(10);

    await vi.waitFor(async () => {
      await expect(fs.access(old)).rejects.toThrow();
    });
    await expect(fs.access(recent)).resolves.toBeUndefined();
  });

  it("keeps ignoring a redelivered event id after a restart", async () => {
    expect(await store.storeEvents([event("webhook-d1")])).toBe(1);

    const restarted = new EventStore({ storageDirectory: dir }, logger);

    expect(await restarted.storeEvents([event("webhook-d1")])).toBe(0);
    expect(await restarted.storeEvents([event("webhook-d1"), event("webhook-d2")])).toBe(1);
    expect((await restarted.getEventsPage({ limit: 10 })).events.map((e) => e.id).sort()).toEqual([
      "webhook-d1",
      "webhook-d2",
    ]);
  });

  describe("reads skip files that cannot hold a match", () => {
    // A malformed line logs a warning if (and only if) its file is read.
    const writeStaleFile = () =>
      fs.writeFile(path.join(dir, "events-2000-01-01.jsonl"), "not json\n");

    it("resuming from Last-Event-ID reads only files at or after the anchor", async () => {
      await store.storeEvents([event("e1", "2026-01-01T00:00:00.000Z"), event("e2")]);
      await writeStaleFile();
      const restarted = new EventStore({ storageDirectory: dir }, logger);

      const missed = await restarted.getEventsSince("e1", 10);

      expect(missed.map((e) => e.id)).toEqual(["e2"]);
      // e1 sits in today's file (stored today); the 2000 file is never opened for the anchor
      // because today's file is searched first.
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("a first page is served from the newest file without opening older ones", async () => {
      await store.storeEvents([event("a"), event("b"), event("c")]);
      await writeStaleFile();
      const restarted = new EventStore({ storageDirectory: dir }, logger);

      const page = await restarted.getEventsPage({ limit: 2 });

      expect(page.events).toHaveLength(2);
      expect(page.nextCursor).toBeDefined();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("a replay from a recent timestamp never opens old files", async () => {
      await store.storeEvents([event("a")]);
      await writeStaleFile();

      const since = new Date(Date.now() - 60_000).toISOString();
      const events = await store.getEventsFromTimestamp(since);

      expect(events.map((e) => e.id)).toEqual(["a"]);
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });
});
