import { describe, expect, it } from "vitest";
import {
  type ConnectionPage,
  connectionAfterFromCursor,
  listFromConnection,
  listFromRestPage,
  listResultViolations,
  restHasNext,
  restPageFromCursor,
} from "../../../../domain/contract";
import { ValidationError } from "../../../../domain/errors";

describe("listFromConnection", () => {
  const pages: Record<string, ConnectionPage<{ title: string }>> = {
    first: {
      nodes: [{ title: "a" }, null, { title: "b" }],
      pageInfo: { hasNextPage: true, endCursor: "Y3Vyc29yOjI=" },
      totalCount: 3,
    },
    second: {
      nodes: [{ title: "c" }],
      pageInfo: { hasNextPage: false, endCursor: "Y3Vyc29yOjM=" },
      totalCount: 3,
    },
  };

  it("walks a two-page connection with an opaque cursor and consistent envelopes", () => {
    const first = listFromConnection(pages.first, (n) => n.title);
    expect(first.items).toEqual(["a", "b"]);
    expect(first.pageInfo.hasMore).toBe(true);
    expect(first.truncated).toBe(true);
    expect(first.total).toBe(3);
    expect(first.pageInfo.nextCursor).not.toContain("Y3Vyc29yOjI=");
    expect(listResultViolations(first)).toEqual([]);

    // The cursor round-trips to the connection's own endCursor, nothing else.
    expect(connectionAfterFromCursor(first.pageInfo.nextCursor)).toBe("Y3Vyc29yOjI=");

    const second = listFromConnection(pages.second, (n) => n.title, {
      cursor: first.pageInfo.nextCursor,
    });
    expect(second.items).toEqual(["c"]);
    expect(second.pageInfo).toEqual({ hasMore: false });
    expect(second.truncated).toBe(false);
    expect(listResultViolations(second)).toEqual([]);
  });

  it("never reports a page with a next page but no endCursor as complete", () => {
    const result = listFromConnection(
      { nodes: [{ title: "a" }], pageInfo: { hasNextPage: true, endCursor: null } },
      (n) => n.title
    );
    expect(result.pageInfo.hasMore).toBe(true);
    expect(result.pageInfo.nextCursor).toBeUndefined();
    expect(result.truncated).toBe(true);
  });
});

describe("listFromRestPage", () => {
  it("encodes the next REST page into an opaque cursor that decodes back", () => {
    const first = listFromRestPage(["a", "b"], { page: 1, perPage: 2 });
    expect(first.pageInfo.hasMore).toBe(true);
    expect(restPageFromCursor(first.pageInfo.nextCursor)).toBe(2);
    expect(first.pageInfo.nextCursor).not.toMatch(/page/);

    const last = listFromRestPage(["c"], { page: 2, perPage: 2, total: 3 });
    expect(last.pageInfo).toEqual({ hasMore: false });
    expect(last.truncated).toBe(false);
    expect(listResultViolations(last)).toEqual([]);
  });

  it("prefers the Link header over page fill", () => {
    expect(restHasNext('<https://api.github.com/x?page=3>; rel="next", <y>; rel="last"')).toBe(
      true
    );
    expect(restHasNext('<https://api.github.com/x?page=1>; rel="prev"')).toBe(false);
    expect(restHasNext(undefined)).toBeUndefined();

    // A full page whose Link header says there is no next page is the last page.
    const result = listFromRestPage(["a", "b"], { page: 3, perPage: 2, hasNext: false });
    expect(result.pageInfo.hasMore).toBe(false);
    expect(result.truncated).toBe(false);
  });

  it("starts at page 1 without a cursor", () => {
    expect(restPageFromCursor(undefined)).toBe(1);
  });
});

describe("cursor misuse", () => {
  it.each(["not-a-cursor", "e30", ""])("rejects the malformed cursor %j", (cursor) => {
    expect(() => restPageFromCursor(cursor)).toThrow(ValidationError);
  });

  it("rejects a cursor of the other paging kind instead of restarting from page 1", () => {
    const gql = listFromConnection(
      { nodes: [1], pageInfo: { hasNextPage: true, endCursor: "x" } },
      (n) => n
    ).pageInfo.nextCursor;
    const rest = listFromRestPage([1], { page: 1, perPage: 1 }).pageInfo.nextCursor;

    expect(() => restPageFromCursor(gql)).toThrow(/Invalid cursor/);
    expect(() => connectionAfterFromCursor(rest)).toThrow(/Invalid cursor/);
  });
});
