import {
  type IssueCommentPageReader,
  REJECTION_MARKER,
  reworkKey,
} from "../../domain/insights/rework";
import type { SnapshotItem } from "../../domain/insights/snapshot";

export interface ReworkScannerOptions {
  /** Comment pages (requests) one scan may spend across all items. Default 20. */
  maxPages?: number;
  /** Comments per page. Default 100. */
  pageSize?: number;
  /** Items scanned at once. Default 4. */
  concurrency?: number;
}

/** What a scan learned about the items it was asked about. */
export interface ReworkScanResult {
  /** Exact rejection counts by `reworkKey(item)` (repository + number): the whole thread was paged. */
  counts: Map<string, number>;
  /** In-review items the budget left uncounted. */
  skipped: number;
}

const DEFAULT_MAX_PAGES = 20;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_CONCURRENCY = 4;
/** Cached counts kept (a count is valid until its issue's `updatedAt` moves). */
const CACHE_LIMIT = 500;

/**
 * Counts the platform's rejection markers on the threads of in-review items, completely: the
 * snapshot only sees an issue's 10 newest comments. It runs beside the snapshot read, never in
 * it, and touches only the items passed in. A count is cached against the issue's `updatedAt`
 * (a new comment moves it), so an unchanged thread is never paged again. The page budget bounds
 * one scan; items the budget cannot finish are reported in `skipped`, never counted partially.
 */
export class ReworkScanner {
  private readonly cache = new Map<string, { updatedAt: string; count: number }>();
  private readonly maxPages: number;
  private readonly pageSize: number;
  private readonly concurrency: number;

  constructor(
    private readonly comments: IssueCommentPageReader,
    options: ReworkScannerOptions = {}
  ) {
    this.maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
    this.pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
    this.concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  }

  async scan(items: readonly SnapshotItem[]): Promise<ReworkScanResult> {
    const counts = new Map<string, number>();
    const pending: SnapshotItem[] = [];
    for (const item of items) {
      const hit = this.cache.get(reworkKey(item));
      if (hit && hit.updatedAt === item.updatedAt) counts.set(reworkKey(item), hit.count);
      else pending.push(item);
    }

    let pagesLeft = this.maxPages;
    let skipped = 0;
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < pending.length) {
        const item = pending[next++] as SnapshotItem;
        let count = 0;
        let after: string | null = null;
        let outcome: "done" | "gone" | "budget" = "budget";
        while (pagesLeft > 0) {
          pagesLeft--;
          const page = await this.comments.readPage(
            { repository: item.repository, number: item.number },
            after,
            this.pageSize
          );
          if (page === undefined) {
            outcome = "gone";
            break;
          }
          count += page.bodies.filter((body) => body.includes(REJECTION_MARKER)).length;
          if (!page.hasNextPage) {
            outcome = "done";
            break;
          }
          after = page.endCursor;
        }
        if (outcome === "done") {
          counts.set(reworkKey(item), count);
          this.remember(reworkKey(item), item.updatedAt, count);
        } else if (outcome === "budget") {
          skipped++;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, pending.length) }, worker));
    return { counts, skipped };
  }

  private remember(key: string, updatedAt: string, count: number): void {
    this.cache.delete(key);
    this.cache.set(key, { updatedAt, count });
    if (this.cache.size > CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }
}
