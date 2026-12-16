import * as fs from "node:fs/promises";
import * as path from "node:path";
import { countOf } from "../../domain/text";
import { CACHE_DIRECTORY, EVENT_RETENTION_DAYS, MAX_EVENTS_IN_MEMORY } from "../../env";
import { type ILogger, Logger } from "../logger/index";
import type { ResourceEvent } from "./GitHubWebhookHandler";

/**
 * `events-<date>.jsonl` (current layout: one rolling file per day) or the legacy
 * `events-<date>-<n>.json` array files, which stay readable. Group 1 is the date.
 *
 * The event log is a per-instance file: one server process appends to it. Two
 * instances sharing a directory would interleave days; run a single writer (see
 * docs/features/persistence-and-events.md).
 */
const EVENT_FILE_PATTERN = /^events-(\d{4}-\d{2}-\d{2})(?:-\d{4})?\.jsonl?$/;

export interface EventStoreOptions {
  retentionDays: number;
  maxEventsInMemory: number;
  storageDirectory: string;
  enableCompression: boolean;
}

export interface EventQuery {
  resourceType?: string;
  resourceId?: string;
  eventType?: string;
  /** Fine-grained kind, e.g. `issues.labeled`, `insight.raised`. */
  kind?: string;
  source?: string;
  fromTimestamp?: string;
  toTimestamp?: string;
  limit?: number;
  offset?: number;
}

export interface EventPageQuery extends Omit<EventQuery, "offset" | "limit"> {
  /** Opaque cursor from a previous page's `nextCursor`; omit for the first page. */
  cursor?: string;
  /** Page size, 1..{@link MAX_EVENT_PAGE_SIZE}; default {@link DEFAULT_EVENT_PAGE_SIZE}. */
  limit?: number;
}

export interface EventPage {
  /** Newest first. */
  events: ResourceEvent[];
  /** Pass back as `cursor` for the next (older) page; absent on the last page. */
  nextCursor?: string;
}

export const DEFAULT_EVENT_PAGE_SIZE = 100;
export const MAX_EVENT_PAGE_SIZE = 1000;

/** Thrown for a cursor that was not issued by {@link EventStore.getEventsPage}. */
export class InvalidEventCursorError extends Error {
  constructor() {
    super("Invalid event cursor: pass the nextCursor value returned by a previous page unchanged");
    this.name = "InvalidEventCursorError";
  }
}

interface CursorPosition {
  t: string;
  i: string;
}

/** Total order, newest first: timestamp desc, then id desc (ids are unique). */
function compareNewestFirst(a: ResourceEvent, b: ResourceEvent): number {
  if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? 1 : -1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

function encodeCursor(event: ResourceEvent): string {
  const position: CursorPosition = { t: event.timestamp, i: event.id };
  return Buffer.from(JSON.stringify(position), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): CursorPosition {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as CursorPosition).t === "string" &&
      typeof (parsed as CursorPosition).i === "string"
    ) {
      return parsed as CursorPosition;
    }
  } catch {
    // fall through
  }
  throw new InvalidEventCursorError();
}

function matchesQuery(event: ResourceEvent, query: EventQuery): boolean {
  if (query.resourceType && event.resourceType !== query.resourceType) return false;
  if (query.resourceId && event.resourceId !== query.resourceId) return false;
  if (query.eventType && event.type !== query.eventType) return false;
  if (query.kind && event.kind !== query.kind) return false;
  if (query.source && event.source !== query.source) return false;
  if (query.fromTimestamp && event.timestamp < query.fromTimestamp) return false;
  if (query.toTimestamp && event.timestamp > query.toTimestamp) return false;
  return true;
}

/** How often retention runs while the store is serving. */
const RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** The date part (`YYYY-MM-DD`) of an event file name, or undefined for a foreign name. */
function fileDateOf(file: string): string | undefined {
  return EVENT_FILE_PATTERN.exec(file)?.[1];
}

/**
 * The latest instant an event stored in the day-`date` file can carry: events are stamped
 * at or before the moment they are appended, so nothing in a file is newer than its day's end.
 * This is what lets a time-bounded read skip whole files.
 */
function endOfFileDay(date: string): string {
  return `${date}T23:59:59.999Z`;
}

export interface EventStoreStats {
  totalEvents: number;
  eventsInMemory: number;
  eventsOnDisk: number;
  oldestEvent?: string;
  newestEvent?: string;
  storageSize: number;
}

export class EventStore {
  private readonly logger: ILogger;
  private readonly options: EventStoreOptions;
  private readonly eventsDirectory: string;
  private directoryInitialized = false;

  // In-memory event buffer for fast access
  private memoryBuffer: ResourceEvent[] = [];
  private eventIndex = new Map<string, number>(); // eventId -> buffer index

  // Ids of every stored event inside the retention window, loaded from disk on the first write
  // after a start: a redelivery after a restart (or after the buffer rolled over) is still a duplicate.
  private knownIds?: Set<string>;
  private retentionTimer?: NodeJS.Timeout;

  // All writes run one at a time: concurrent appenders cannot interleave or lose events.
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(options?: Partial<EventStoreOptions>, logger?: ILogger) {
    this.logger = logger ?? Logger.getInstance();
    this.options = {
      retentionDays: options?.retentionDays || EVENT_RETENTION_DAYS,
      maxEventsInMemory: options?.maxEventsInMemory || MAX_EVENTS_IN_MEMORY,
      storageDirectory: options?.storageDirectory || path.join(CACHE_DIRECTORY, "events"),
      enableCompression: options?.enableCompression ?? true,
    };

    this.eventsDirectory = this.options.storageDirectory;
  }

  /**
   * Store a new event
   */
  async storeEvent(event: ResourceEvent): Promise<number> {
    return this.storeEvents([event]);
  }

  /**
   * Prunes events past `retentionDays` now and then every `intervalMs` while the process
   * serves (the timer is unref'd and never keeps it alive). Idempotent; stop with
   * {@link stopRetention}.
   */
  startRetention(intervalMs: number = RETENTION_SWEEP_INTERVAL_MS): void {
    this.stopRetention();
    this.retentionTimer = setInterval(() => void this.cleanup(), intervalMs);
    this.retentionTimer.unref();
    void this.cleanup();
  }

  stopRetention(): void {
    if (this.retentionTimer) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = undefined;
    }
  }

  /**
   * Store events as one serialized batch. Persisted first, then buffered: a failed
   * write leaves nothing in memory, so a retry of the same event stores it again.
   * An event id already stored is a redelivery and is ignored. Resolves with how many
   * events were new (0 = every one was already stored).
   */
  async storeEvents(events: ResourceEvent[]): Promise<number> {
    if (events.length === 0) {
      return 0;
    }

    try {
      return await this.enqueue(async () => {
        await this.ensureDirectoryExists();
        const known = await this.loadKnownIds();

        const fresh = events.filter((event) => {
          if (known.has(event.id)) return false;
          known.add(event.id);
          return true;
        });
        if (fresh.length === 0) return 0;

        try {
          await this.appendToDisk(fresh);
        } catch (error) {
          for (const event of fresh) known.delete(event.id);
          throw error;
        }
        for (const event of fresh) {
          this.addToMemoryBuffer(event);
        }
        this.logger.debug(`Stored ${countOf(fresh.length, "event")}`);
        return fresh.length;
      });
    } catch (error) {
      this.logger.error(`Failed to store ${countOf(events.length, "event")}:`, error);
      throw error;
    }
  }

  /**
   * Get events by query
   */
  async getEvents(query: EventQuery = {}): Promise<ResourceEvent[]> {
    try {
      // First check memory buffer
      let events = this.queryMemoryBuffer(query);

      // If we need more events or specific time range, check disk
      if (this.needsDiskQuery(query, events.length)) {
        const diskEvents = await this.queryDiskEvents(query);
        events = this.mergeAndDeduplicateEvents(events, diskEvents);
      }

      // Apply final filtering and sorting
      events = this.applyFinalFiltering(events, query);

      this.logger.debug(`Retrieved ${events.length} events for query`);
      return events;
    } catch (error) {
      this.logger.error("Failed to get events:", error);
      throw error;
    }
  }

  /**
   * Get events from a specific timestamp (for replay)
   */
  async getEventsFromTimestamp(timestamp: string, limit?: number): Promise<ResourceEvent[]> {
    return this.getEvents({
      fromTimestamp: timestamp,
      limit: limit || 1000,
    });
  }

  /**
   * Cursor-paginated read, newest first, in a total order (timestamp, id) that does
   * not change as events arrive: paging to the end returns every matching event
   * exactly once, and events stored mid-walk (newer than the first page) never
   * shift later pages. Memory is read first; disk only when memory cannot fill the
   * page.
   */
  async getEventsPage(query: EventPageQuery = {}): Promise<EventPage> {
    const limit = Math.min(
      Math.max(1, Math.floor(query.limit ?? DEFAULT_EVENT_PAGE_SIZE)),
      MAX_EVENT_PAGE_SIZE
    );
    const position = query.cursor ? decodeCursor(query.cursor) : undefined;
    // Cursor position is inclusive for the disk/memory filters, exact for the cut below.
    const filter: EventQuery = {
      resourceType: query.resourceType,
      resourceId: query.resourceId,
      eventType: query.eventType,
      kind: query.kind,
      source: query.source,
      fromTimestamp: query.fromTimestamp,
      toTimestamp:
        position && (!query.toTimestamp || position.t < query.toTimestamp)
          ? position.t
          : query.toTimestamp,
    };
    const afterCursor = (e: ResourceEvent): boolean =>
      !position || e.timestamp < position.t || (e.timestamp === position.t && e.id < position.i);

    // Fetch one extra to know whether another page exists.
    let candidates = this.queryMemoryBuffer(filter).filter(afterCursor);
    if (candidates.length <= limit) {
      // Disk is read newest file first and stops once older files cannot reach the page.
      const disk = (await this.queryDiskEvents(filter, limit + 1)).filter(afterCursor);
      candidates = this.mergeAndDeduplicateEvents(candidates, disk);
    }
    candidates.sort(compareNewestFirst);

    const events = candidates.slice(0, limit);
    const page: EventPage = { events };
    if (candidates.length > limit) {
      page.nextCursor = encodeCursor(events[events.length - 1]);
    }
    return page;
  }

  /**
   * Events strictly newer than `lastEventId` (SSE `Last-Event-ID` resume), oldest
   * first so a client replays in order. An id the store no longer holds resumes from
   * nothing rather than guessing a time.
   */
  async getEventsSince(lastEventId: string, limit = 100): Promise<ResourceEvent[]> {
    const anchor =
      this.memoryBuffer.find((e) => e.id === lastEventId) ?? (await this.findOnDisk(lastEventId));
    if (!anchor) return [];
    // Only files that can hold an event at or after the anchor are read.
    const all = this.mergeAndDeduplicateEvents(
      this.queryMemoryBuffer({ fromTimestamp: anchor.timestamp }),
      await this.queryDiskEvents({ fromTimestamp: anchor.timestamp })
    );
    return all
      .filter((e) => compareNewestFirst(e, anchor) < 0)
      .sort((a, b) => compareNewestFirst(b, a))
      .slice(0, limit);
  }

  /**
   * Get recent events
   */
  async getRecentEvents(limit: number = 100): Promise<ResourceEvent[]> {
    const events = [...this.memoryBuffer]
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, limit);

    return events;
  }

  /**
   * Clean up old events based on retention policy
   */
  async cleanup(): Promise<void> {
    try {
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - this.options.retentionDays);
      const cutoffTimestamp = cutoffDate.toISOString();

      // Serialized with writes so the known-id set is never rebuilt mid-append.
      await this.enqueue(async () => {
        // Clean memory buffer
        const initialMemorySize = this.memoryBuffer.length;
        this.memoryBuffer = this.memoryBuffer.filter((event) => event.timestamp >= cutoffTimestamp);
        this.rebuildEventIndex();

        // Clean disk files
        const deletedFiles = await this.cleanupDiskFiles(cutoffDate);
        if (deletedFiles > 0) this.knownIds = undefined;

        if (deletedFiles > 0 || initialMemorySize !== this.memoryBuffer.length) {
          this.logger.info(
            `Cleanup completed: removed ${initialMemorySize - this.memoryBuffer.length} events from memory, ${deletedFiles} files from disk`
          );
        }
      });
    } catch (error) {
      this.logger.error("Failed to cleanup events:", error);
    }
  }

  /**
   * Get event store statistics
   */
  async getStats(): Promise<EventStoreStats> {
    try {
      const diskStats = await this.getDiskStats();

      const stats: EventStoreStats = {
        totalEvents: this.memoryBuffer.length + diskStats.eventCount,
        eventsInMemory: this.memoryBuffer.length,
        eventsOnDisk: diskStats.eventCount,
        storageSize: diskStats.totalSize,
      };

      if (this.memoryBuffer.length > 0) {
        const sortedEvents = [...this.memoryBuffer].sort((a, b) =>
          a.timestamp.localeCompare(b.timestamp)
        );
        stats.oldestEvent = sortedEvents[0].timestamp;
        stats.newestEvent = sortedEvents[sortedEvents.length - 1].timestamp;
      }

      return stats;
    } catch (error) {
      this.logger.error("Failed to get event store stats:", error);
      throw error;
    }
  }

  /**
   * Add event to memory buffer
   */
  private addToMemoryBuffer(event: ResourceEvent): void {
    // Check if event already exists
    if (this.eventIndex.has(event.id)) {
      return; // Duplicate event, skip
    }

    // Add to buffer
    this.memoryBuffer.push(event);
    this.eventIndex.set(event.id, this.memoryBuffer.length - 1);

    // Trim buffer if it exceeds max size
    if (this.memoryBuffer.length > this.options.maxEventsInMemory) {
      const eventsToRemove = this.memoryBuffer.length - this.options.maxEventsInMemory;
      this.memoryBuffer.splice(0, eventsToRemove);

      // Update index
      this.rebuildEventIndex();

      this.logger.debug(`Trimmed ${eventsToRemove} events from memory buffer`);
    }
  }

  /**
   * Rebuild event index after buffer modifications
   */
  private rebuildEventIndex(): void {
    this.eventIndex.clear();
    this.memoryBuffer.forEach((event, index) => {
      this.eventIndex.set(event.id, index);
    });
  }

  /** Runs `task` after every earlier write finished; a failed write does not block later ones. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(task);
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  /**
   * Append events to today's single JSONL file (one JSON document per line). Only
   * ever called from inside {@link enqueue}.
   */
  private async appendToDisk(events: ResourceEvent[]): Promise<void> {
    const today = new Date().toISOString().split("T")[0]; // YYYY-MM-DD
    const filepath = path.join(this.eventsDirectory, this.getEventFileName(today));
    const lines = `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
    try {
      await fs.appendFile(filepath, lines, "utf8");
    } catch (error) {
      this.logger.error(`Failed to persist events to ${filepath}:`, error);
      throw error;
    }
  }

  /** Event files on disk: `events-<date>.jsonl`, plus legacy `events-<date>-<n>.json` arrays. */
  private async listEventFiles(): Promise<string[]> {
    const files = await fs.readdir(this.eventsDirectory);
    return files.filter((f) => EVENT_FILE_PATTERN.test(f)).sort();
  }

  /** Ids of all stored events still inside retention; read from disk once, then kept current by writes. */
  private async loadKnownIds(): Promise<Set<string>> {
    if (this.knownIds) return this.knownIds;
    const ids = new Set<string>(this.memoryBuffer.map((event) => event.id));
    try {
      for (const file of await this.listEventFiles()) {
        try {
          for (const event of await this.readEventFile(file)) ids.add(event.id);
        } catch (error) {
          this.logger.warn(`Failed to read event file ${file}:`, error);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    this.knownIds = ids;
    return ids;
  }

  /** The stored event with `id`, searching the newest file first. */
  private async findOnDisk(id: string): Promise<ResourceEvent | undefined> {
    try {
      for (const file of (await this.listEventFiles()).reverse()) {
        try {
          const found = (await this.readEventFile(file)).find((event) => event.id === id);
          if (found) return found;
        } catch (error) {
          this.logger.warn(`Failed to read event file ${file}:`, error);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.logger.error("Failed to search disk events:", error);
      }
    }
    return undefined;
  }

  /** Every event in one file. A malformed JSONL line (torn write) is skipped, not fatal. */
  private async readEventFile(file: string): Promise<ResourceEvent[]> {
    const content = await fs.readFile(path.join(this.eventsDirectory, file), "utf8");
    if (file.endsWith(".json")) {
      return JSON.parse(content) as ResourceEvent[];
    }
    const events: ResourceEvent[] = [];
    for (const line of content.split("\n")) {
      if (line.trim() === "") continue;
      try {
        events.push(JSON.parse(line) as ResourceEvent);
      } catch {
        this.logger.warn(`Skipping a malformed line in event file ${file}`);
      }
    }
    return events;
  }

  /**
   * Query events from memory buffer
   */
  private queryMemoryBuffer(query: EventQuery): ResourceEvent[] {
    return this.memoryBuffer.filter((e) => matchesQuery(e, query));
  }

  /**
   * Query events from disk files
   */
  private async queryDiskEvents(query: EventQuery, newest?: number): Promise<ResourceEvent[]> {
    const events: ResourceEvent[] = [];

    try {
      // Files that end before `fromTimestamp` cannot hold a match: never read them.
      let files = (await this.listEventFiles()).filter((file) => {
        const date = fileDateOf(file);
        return !query.fromTimestamp || !date || endOfFileDay(date) >= query.fromTimestamp;
      });
      // Asked for only the newest N: read newest file first and stop once the Nth newest
      // match is later than anything an older file can hold.
      if (newest !== undefined) files = files.reverse();
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        try {
          const fileEvents = await this.readEventFile(file);
          events.push(...fileEvents.filter((event) => matchesQuery(event, query)));
        } catch (error) {
          this.logger.warn(`Failed to read event file ${file}:`, error);
        }
        const nextDate =
          newest !== undefined && i + 1 < files.length ? fileDateOf(files[i + 1]) : undefined;
        if (nextDate && events.length >= (newest as number)) {
          const nth = [...events].sort(compareNewestFirst)[(newest as number) - 1];
          if (nth.timestamp > endOfFileDay(nextDate)) break;
        }
      }
    } catch (error) {
      // No events directory means nothing was ever persisted.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.logger.error("Failed to query disk events:", error);
      }
    }

    return events;
  }

  /**
   * Check if we need to query disk based on query and memory results
   */
  private needsDiskQuery(query: EventQuery, memoryResultCount: number): boolean {
    // If we have a specific time range that might extend beyond memory
    if (query.fromTimestamp || query.toTimestamp) {
      return true;
    }

    // If we need more results than what's in memory
    if (query.limit && query.limit > memoryResultCount) {
      return true;
    }

    return false;
  }

  /**
   * Merge and deduplicate events from memory and disk
   */
  private mergeAndDeduplicateEvents(
    memoryEvents: ResourceEvent[],
    diskEvents: ResourceEvent[]
  ): ResourceEvent[] {
    const eventMap = new Map<string, ResourceEvent>();

    // Add memory events (they take precedence)
    for (const event of memoryEvents) {
      eventMap.set(event.id, event);
    }

    // Add disk events (only if not already in memory)
    for (const event of diskEvents) {
      if (!eventMap.has(event.id)) {
        eventMap.set(event.id, event);
      }
    }

    return Array.from(eventMap.values());
  }

  /**
   * Apply final filtering and sorting
   */
  private applyFinalFiltering(events: ResourceEvent[], query: EventQuery): ResourceEvent[] {
    // Sort by timestamp (newest first)
    events.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

    // Apply offset and limit
    if (query.offset) {
      events = events.slice(query.offset);
    }
    if (query.limit) {
      events = events.slice(0, query.limit);
    }

    return events;
  }

  /** One rolling file per day. */
  private getEventFileName(date: string): string {
    return `events-${date}.jsonl`;
  }

  /**
   * Clean up old disk files
   */
  private async cleanupDiskFiles(cutoffDate: Date): Promise<number> {
    let deletedFiles = 0;

    try {
      for (const file of await this.listEventFiles()) {
        const dateMatch = EVENT_FILE_PATTERN.exec(file);
        if (dateMatch) {
          const fileDate = new Date(dateMatch[1]);
          if (fileDate < cutoffDate) {
            const filepath = path.join(this.eventsDirectory, file);
            await fs.unlink(filepath);
            deletedFiles++;
            this.logger.debug(`Deleted old event file: ${file}`);
          }
        }
      }
    } catch (error) {
      // No events directory means nothing was ever persisted: nothing to clean.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.logger.error("Failed to cleanup disk files:", error);
      }
    }

    return deletedFiles;
  }

  /**
   * Get disk storage statistics
   */
  private async getDiskStats(): Promise<{ eventCount: number; totalSize: number }> {
    let eventCount = 0;
    let totalSize = 0;

    try {
      for (const file of await this.listEventFiles()) {
        try {
          const filepath = path.join(this.eventsDirectory, file);
          const stats = await fs.stat(filepath);
          totalSize += stats.size;

          eventCount += (await this.readEventFile(file)).length;
        } catch (error) {
          this.logger.warn(`Failed to get stats for event file ${file}:`, error);
        }
      }
    } catch (error) {
      this.logger.error("Failed to get disk stats:", error);
    }

    return { eventCount, totalSize };
  }

  /**
   * Ensure events directory exists
   */
  private async ensureDirectoryExists(): Promise<void> {
    if (this.directoryInitialized) {
      return;
    }

    try {
      // Create parent directory first if it doesn't exist
      const parentDir = path.dirname(this.eventsDirectory);
      await fs.mkdir(parentDir, { recursive: true });

      // Then create the events directory
      await fs.mkdir(this.eventsDirectory, { recursive: true });

      this.directoryInitialized = true;
    } catch (error) {
      this.logger.error("Failed to create events directory:", error);
      throw error;
    }
  }
}
