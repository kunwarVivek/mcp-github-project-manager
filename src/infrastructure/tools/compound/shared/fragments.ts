import { z } from "zod";

/** Optional retry-safety key for create actions: a repeat with the same key and arguments replays the first result. */
export const idempotencyKeySchema = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe(
    "Idempotency key (1-128 chars) for create actions: retrying with the same key and arguments returns the first result instead of creating a duplicate; reusing it with different arguments is an error. Kept for 24 hours."
  );

/** Optional page cursor for list actions that return `nextCursor`. */
export const cursorSchema = z
  .string()
  .optional()
  .describe("Cursor from a previous page's `nextCursor`; omit for the first page");
