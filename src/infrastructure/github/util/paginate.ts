import type { ILogger } from "../../logger";

/** Hard cap on pages read from one connection (100 nodes each). */
export const MAX_CONNECTION_PAGES = 10;

export interface ConnectionPage<T> {
  nodes: T[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

/**
 * Read a GraphQL connection to the end, following `pageInfo`.
 *
 * `fetchPage` receives the cursor to continue after (`null` for the first
 * page) and returns the connection, or `null`/`undefined` when its parent is
 * missing. Stops after {@link MAX_CONNECTION_PAGES} pages and logs a warning
 * rather than looping without bound on a pathological connection.
 */
export async function collectConnection<T>(
  fetchPage: (after: string | null) => Promise<ConnectionPage<T> | null | undefined>,
  logger: ILogger,
  description: string
): Promise<T[]> {
  const all: T[] = [];
  let after: string | null = null;

  for (let page = 1; page <= MAX_CONNECTION_PAGES; page++) {
    const connection = await fetchPage(after);
    if (!connection) return all;

    all.push(...(connection.nodes ?? []));

    if (!connection.pageInfo?.hasNextPage) return all;
    after = connection.pageInfo.endCursor;
    if (!after) return all;
  }

  logger.warn(
    `${description} truncated after ${MAX_CONNECTION_PAGES} pages (${all.length} nodes); more exist`
  );
  return all;
}

/** How {@link scanPages} reads one cursor-paginated connection. */
export interface PageScan<Page> {
  /** The request for the page after `after`; `undefined` asks for the first page. */
  fetchPage: (after: string | undefined) => Promise<Page>;
  /** Take the page in. `true` stops the scan: it has what it needs. */
  take: (page: Page) => boolean;
  /** The cursor that requests the page after `page`; `undefined` when `page` is the last one. */
  cursorAfter: (page: Page) => string | undefined;
  /** The most pages one scan reads. */
  maxPages: number;
}

/**
 * Read a connection page by page until `scan.take` stops it.
 *
 * Each page's cursor is only known from the page before it, so the pages come one request after
 * the other, unless `guess` holds the cursors an earlier scan of the same connection followed (the
 * value this function returned then): those pages are requested together with the first one. A
 * request is fully determined by its cursor, so a guessed page is the page the sequential scan
 * would ask for exactly when its cursor is the one the page before it really ended on; that is
 * checked before the page is used. Any other guessed page (the connection changed since, the
 * cursor is gone) is dropped unread and the scan goes on one request at a time from the real
 * cursor. A wrong guess costs requests, never the result.
 *
 * @returns the cursors this scan followed, in order: the next scan's `guess`.
 */
export async function scanPages<Page>(
  scan: PageScan<Page>,
  guess: readonly string[] = []
): Promise<string[]> {
  interface Read {
    after: string | undefined;
    page: Promise<Page>;
  }
  const request = (after: string | undefined): Read => ({ after, page: scan.fetchPage(after) });
  const reads = [request(undefined), ...guess.slice(0, scan.maxPages - 1).map(request)];
  // A guess that is dropped unread must not surface as an unhandled rejection.
  for (const read of reads.slice(1)) read.page.catch(() => undefined);

  const followed: string[] = [];
  let after: string | undefined;
  for (let n = 0; n < scan.maxPages; n++) {
    const guessed = reads[n];
    const read = guessed !== undefined && guessed.after === after ? guessed : request(after);
    const page = await read.page;
    if (after !== undefined) followed.push(after);
    if (scan.take(page)) break;
    after = scan.cursorAfter(page);
    if (after === undefined) break;
  }
  return followed;
}
