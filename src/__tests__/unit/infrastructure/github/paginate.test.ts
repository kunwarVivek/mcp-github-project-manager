import { describe, expect, it, type Mock, vi } from "vitest";
import {
  type ConnectionPage,
  collectConnection,
  MAX_CONNECTION_PAGES,
  scanPages,
} from "../../../../infrastructure/github/util/paginate";
import type { ILogger } from "../../../../infrastructure/logger";

function makeLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } as unknown as ILogger & { warn: Mock };
}

describe("collectConnection", () => {
  it("follows endCursor across pages and concatenates the nodes", async () => {
    const pages: Record<string, ConnectionPage<number>> = {
      first: { nodes: [1, 2], pageInfo: { hasNextPage: true, endCursor: "c1" } },
      c1: { nodes: [3], pageInfo: { hasNextPage: true, endCursor: "c2" } },
      c2: { nodes: [4], pageInfo: { hasNextPage: false, endCursor: null } },
    };
    const fetchPage = vi.fn(async (after: string | null) => pages[after ?? "first"]);

    const result = await collectConnection(fetchPage, makeLogger(), "numbers");

    expect(result).toEqual([1, 2, 3, 4]);
    expect(fetchPage.mock.calls.map(([after]) => after)).toEqual([null, "c1", "c2"]);
  });

  it("returns what it has when the parent disappears", async () => {
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce({ nodes: [1], pageInfo: { hasNextPage: true, endCursor: "c1" } })
      .mockResolvedValueOnce(null);

    expect(await collectConnection(fetchPage, makeLogger(), "numbers")).toEqual([1]);
  });

  it("stops at the page cap and logs that the result is truncated", async () => {
    const logger = makeLogger();
    const fetchPage = vi.fn(async () => ({
      nodes: [0],
      pageInfo: { hasNextPage: true, endCursor: "more" },
    }));

    const result = await collectConnection(fetchPage, logger, "numbers");

    expect(fetchPage).toHaveBeenCalledTimes(MAX_CONNECTION_PAGES);
    expect(result).toHaveLength(MAX_CONNECTION_PAGES);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("numbers truncated"));
  });
});

/**
 * A connection of `pageCount` pages: page `n` is requested with the cursor `c<n>` (the first with
 * none) and answers after a macrotask, so what a scan sends together shows up in `events` before
 * any answer does. A cursor in `broken` fails when requested.
 */
function connection(pageCount: number, broken: readonly string[] = []) {
  const events: string[] = [];
  const fetchPage = vi.fn(async (after: string | undefined) => {
    const name = after ?? "first";
    events.push(`send ${name}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
    events.push(`answer ${name}`);
    if (broken.includes(name)) throw new Error(`cursor ${name} is gone`);
    const index = after === undefined ? 0 : Number(after.slice(1));
    return { index, next: index + 1 < pageCount ? `c${index + 1}` : undefined };
  });
  const taken: number[] = [];
  const scan = (stopAfter = Number.POSITIVE_INFINITY, maxPages = 10) => ({
    fetchPage,
    take: (page: { index: number }) => {
      taken.push(page.index);
      return page.index + 1 >= stopAfter;
    },
    cursorAfter: (page: { next: string | undefined }) => page.next,
    maxPages,
  });
  return { events, fetchPage, taken, scan };
}

describe("scanPages", () => {
  it("asks for each page only after the one before it answered when it has no guess", async () => {
    const c = connection(3);

    const followed = await scanPages(c.scan());

    expect(c.events).toEqual([
      "send first",
      "answer first",
      "send c1",
      "answer c1",
      "send c2",
      "answer c2",
    ]);
    expect(c.taken).toEqual([0, 1, 2]);
    expect(followed).toEqual(["c1", "c2"]);
  });

  it("asks for every guessed page together with the first and takes them in order", async () => {
    const c = connection(3);

    const followed = await scanPages(c.scan(), ["c1", "c2"]);

    expect(c.events.slice(0, 3)).toEqual(["send first", "send c1", "send c2"]);
    expect(c.fetchPage).toHaveBeenCalledTimes(3);
    expect(c.taken).toEqual([0, 1, 2]);
    expect(followed).toEqual(["c1", "c2"]);
  });

  it("uses a guessed page only when the page before it ended on its cursor", async () => {
    const c = connection(3);

    const followed = await scanPages(c.scan(), ["c1", "moved"]);

    // `moved` was asked for but never used: the real cursor after page 1 is `c2`.
    expect(c.fetchPage.mock.calls.map(([after]) => after)).toEqual([
      undefined,
      "c1",
      "moved",
      "c2",
    ]);
    expect(c.taken).toEqual([0, 1, 2]);
    expect(followed).toEqual(["c1", "c2"]);
  });

  it("drops a guessed page that fails without failing the scan", async () => {
    const c = connection(3, ["moved"]);

    const followed = await scanPages(c.scan(), ["c1", "moved"]);

    expect(c.taken).toEqual([0, 1, 2]);
    expect(followed).toEqual(["c1", "c2"]);
  });

  it("fails like a sequential scan when a guessed page that matches the real cursor fails", async () => {
    const c = connection(3, ["c1"]);

    await expect(scanPages(c.scan(), ["c1"])).rejects.toThrow("cursor c1 is gone");
  });

  it("reports only the cursors of pages it read when `take` stops the scan early", async () => {
    const c = connection(4);

    const followed = await scanPages(c.scan(2), ["c1", "c2", "c3"]);

    expect(c.taken).toEqual([0, 1]);
    expect(followed).toEqual(["c1"]);
  });

  it("never sends more than maxPages requests, guessed ones included", async () => {
    const c = connection(5);

    const followed = await scanPages(c.scan(Number.POSITIVE_INFINITY, 2), ["c1", "c2", "c3"]);

    expect(c.fetchPage).toHaveBeenCalledTimes(2);
    expect(c.taken).toEqual([0, 1]);
    expect(followed).toEqual(["c1"]);
  });

  it("reports no cursors for a connection that is a single page", async () => {
    const c = connection(1);

    expect(await scanPages(c.scan(), ["c1", "c2"])).toEqual([]);
    expect(c.taken).toEqual([0]);
  });
});
