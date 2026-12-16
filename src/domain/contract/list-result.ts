import { z } from "zod";

export const ListViewSchema = z.enum(["summary", "detail"]);
export type ListView = z.infer<typeof ListViewSchema>;

export const PageInfoSchema = z.object({
  nextCursor: z.string().min(1).optional(),
  hasMore: z.boolean(),
});
export type PageInfo = z.infer<typeof PageInfoSchema>;

/**
 * The single list envelope of response contract v2. Every list action returns it,
 * so a caller can always answer "is this everything?":
 * - `hasMore` / `nextCursor`: more pages exist (cursor is opaque);
 * - `truncated`: the result was cut by a cap (page limit, server cap, snapshot cap) —
 *   items beyond it exist but may be unreachable by cursor;
 * - `total`: exact count of matches when known.
 * Lists default to the `summary` view; `detail` carries full entities.
 */
export interface ListResult<T> {
  items: T[];
  total?: number;
  pageInfo: PageInfo;
  truncated: boolean;
  view: ListView;
}

/** Human-readable invariant violations; empty when the envelope is consistent. */
export function listResultViolations<T>(r: ListResult<T>): string[] {
  const out: string[] = [];
  if (r.pageInfo.nextCursor !== undefined && !r.pageInfo.hasMore) {
    out.push("nextCursor present but hasMore is false");
  }
  if (r.total !== undefined) {
    if (!Number.isInteger(r.total) || r.total < r.items.length) {
      out.push("total must be an integer >= items.length");
    }
    if (r.total > r.items.length && !r.pageInfo.hasMore && !r.truncated) {
      out.push("total exceeds items but the result claims to be complete");
    }
    if (r.total === r.items.length && r.pageInfo.hasMore) {
      out.push("hasMore is true although total equals items.length");
    }
  }
  return out;
}

/**
 * The envelope as a schema. `extra` declares the fields an action adds beside the envelope (a
 * list that also reports counts): the published schema forbids undeclared properties, so an
 * action that returns more than the envelope must say so here.
 */
export function listResultSchema<
  T extends z.ZodType,
  X extends z.ZodRawShape = Record<never, never>,
>(item: T, extra?: X) {
  return z
    .object({
      ...extra,
      items: z.array(item),
      total: z.number().int().nonnegative().optional(),
      pageInfo: PageInfoSchema,
      truncated: z.boolean(),
      view: ListViewSchema,
    })
    .superRefine((v, ctx) => {
      for (const message of listResultViolations(v as ListResult<unknown>)) {
        ctx.addIssue({ code: "custom", message });
      }
    });
}

/**
 * Builds a consistent envelope. `hasMore` is derived (cursor present, or total
 * known and larger than what is returned); `truncated` is true when more exists
 * or the producer reports a cap hit.
 */
export function makeListResult<T>(
  items: T[],
  options: {
    total?: number;
    nextCursor?: string;
    hasMore?: boolean;
    capped?: boolean;
    view?: ListView;
  } = {}
): ListResult<T> {
  const hasMore =
    options.hasMore ??
    (options.nextCursor !== undefined ||
      (options.total !== undefined && options.total > items.length));
  const pageInfo: PageInfo = hasMore
    ? {
        hasMore: true,
        ...(options.nextCursor !== undefined ? { nextCursor: options.nextCursor } : {}),
      }
    : { hasMore: false };
  return {
    items,
    ...(options.total !== undefined ? { total: options.total } : {}),
    pageInfo,
    truncated: hasMore || options.capped === true,
    view: options.view ?? "summary",
  };
}
