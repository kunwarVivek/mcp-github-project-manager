import { ValidationError } from "../errors";
import { type ListResult, type ListView, makeListResult } from "./list-result";

/**
 * Opaque cursors and list builders: the one paging vocabulary of response
 * contract v2 (`limit` + `cursor`). A cursor encodes either a REST page number
 * or a GraphQL `endCursor`; callers treat it as an opaque string. Services use
 * these builders so a list action never returns a bare array or silently stops
 * at the first page.
 */

type CursorBody = { k: "rest"; page: number } | { k: "gql"; after: string };

const encode = (body: CursorBody): string =>
  Buffer.from(JSON.stringify(body), "utf8").toString("base64url");

function decode(cursor: string, kind: CursorBody["k"]): CursorBody {
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    body = undefined;
  }
  const candidate = body as Partial<{ k: string; page: unknown; after: unknown }> | undefined;
  if (candidate?.k === kind) {
    if (kind === "rest" && Number.isInteger(candidate.page) && (candidate.page as number) >= 1) {
      return { k: "rest", page: candidate.page as number };
    }
    if (kind === "gql" && typeof candidate.after === "string" && candidate.after.length > 0) {
      return { k: "gql", after: candidate.after };
    }
  }
  throw new ValidationError(
    "Invalid cursor: pass the `nextCursor` of a previous response of the same action, unchanged."
  );
}

/** The REST page a cursor points at (1 without a cursor). Throws `ValidationError` on a foreign or malformed cursor. */
export function restPageFromCursor(cursor?: string): number {
  return cursor === undefined ? 1 : (decode(cursor, "rest") as { page: number }).page;
}

/** The GraphQL `after` value a cursor points at (undefined without a cursor). Throws `ValidationError` on a foreign or malformed cursor. */
export function connectionAfterFromCursor(cursor?: string): string | undefined {
  return cursor === undefined ? undefined : (decode(cursor, "gql") as { after: string }).after;
}

/**
 * Whether a REST `Link` header announces a next page; undefined when the
 * header is absent (the caller then falls back to a length-based guess).
 */
export function restHasNext(linkHeader: string | undefined | null): boolean | undefined {
  if (!linkHeader) return undefined;
  return /<[^>]*>\s*;\s*rel="next"/.test(linkHeader);
}

/** A GraphQL connection as the repositories read it. */
export interface ConnectionPage<N> {
  nodes: ReadonlyArray<N | null | undefined>;
  pageInfo: { hasNextPage: boolean; endCursor?: string | null };
  totalCount?: number;
}

/**
 * `ListResult` of one GraphQL connection page. `total` is the connection's
 * `totalCount` on the first page only: on a later page it would exceed
 * `items.length` while the result is rightly complete, which the envelope
 * invariants forbid. A page that has a next page but no `endCursor` is reported
 * `hasMore` + `truncated` without a cursor, never as complete.
 */
export function listFromConnection<N, T>(
  connection: ConnectionPage<N>,
  toItem: (node: N) => T,
  options: { cursor?: string; view?: ListView; capped?: boolean } = {}
): ListResult<T> {
  const items = connection.nodes.filter((n): n is N => n != null).map(toItem);
  const { hasNextPage, endCursor } = connection.pageInfo;
  return makeListResult(items, {
    hasMore: hasNextPage,
    ...(hasNextPage && endCursor ? { nextCursor: encode({ k: "gql", after: endCursor }) } : {}),
    ...(options.cursor === undefined && connection.totalCount !== undefined
      ? { total: connection.totalCount }
      : {}),
    ...(options.capped ? { capped: true } : {}),
    view: options.view ?? "detail",
  });
}

/**
 * `ListResult` of one REST page. `hasNext` (from a `Link` header, see
 * `restHasNext`) wins; without it a full page (`items.length >= perPage`) is
 * assumed to have a successor. `total` is reported on the first page only, for
 * the same reason as in `listFromConnection`.
 */
export function listFromRestPage<T>(
  items: T[],
  options: {
    page: number;
    perPage: number;
    hasNext?: boolean;
    total?: number;
    /** The source was cut by a cap (the list is complete only up to it). */
    capped?: boolean;
    view?: ListView;
  }
): ListResult<T> {
  const hasMore = options.hasNext ?? items.length >= options.perPage;
  return makeListResult(items, {
    hasMore,
    capped: options.capped,
    ...(hasMore ? { nextCursor: encode({ k: "rest", page: options.page + 1 }) } : {}),
    ...(options.page === 1 && options.total !== undefined ? { total: options.total } : {}),
    view: options.view ?? "detail",
  });
}
