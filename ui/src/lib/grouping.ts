export interface BoundedGroup<T> {
  /** Items to render now. */
  visible: T[];
  /** Loaded items hidden behind "show more". */
  hidden: number;
  /** Items the group has that were never loaded (`total` beyond what was fetched). */
  unloaded: number;
  /** The count to print in the group heading. */
  count: number;
}

/**
 * A list bounded to `limit` rows. `total` is the group's true size when the server sent only
 * part of it; the heading count is `max(total, items)` and the rest is reported as `unloaded`.
 */
export function boundGroup<T>(
  items: readonly T[],
  limit: number,
  options: { total?: number; expanded?: boolean } = {}
): BoundedGroup<T> {
  const count = Math.max(options.total ?? items.length, items.length);
  const shown = options.expanded ? items.length : Math.min(limit, items.length);
  return {
    visible: items.slice(0, shown),
    hidden: items.length - shown,
    unloaded: count - items.length,
    count,
  };
}
