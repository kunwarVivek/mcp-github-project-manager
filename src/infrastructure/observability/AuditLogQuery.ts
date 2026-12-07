/**
 * Read side of the mutation audit log: filter the JSONL records (and its
 * rotated files) by actor / tool / action / outcome / time, newest first, with
 * a stable cursor.
 *
 * The cursor is `<ts>~<n>`: "records older than `ts`, plus the ones sharing
 * `ts` after the first `n`". It stays correct while new records are appended
 * and across rotation, which an offset cursor would not.
 */

import { readFile } from "node:fs/promises";
import type { MutationAuditRecord } from "./MutationAuditLog";

export const DEFAULT_AUDIT_QUERY_LIMIT = 50;
export const MAX_AUDIT_QUERY_LIMIT = 500;

export interface AuditQuery {
  actor?: string;
  tool?: string;
  action?: string;
  outcome?: MutationAuditRecord["outcome"];
  /** Inclusive lower bound, ISO-8601. */
  since?: string;
  /** Exclusive upper bound, ISO-8601. */
  until?: string;
  /** Page size; default 50, capped at 500. */
  limit?: number;
  /** `nextCursor` of the previous page. */
  cursor?: string;
}

export interface AuditQueryResult {
  /** Newest first. */
  records: MutationAuditRecord[];
  /** Present when more matching records exist; pass it back as `cursor`. */
  nextCursor?: string;
}

/** Where the log lives on disk. */
export interface AuditFileSet {
  path: string;
  /** Number of rotated files (`path.1` is the newest rotation). */
  keep: number;
}

export class InvalidAuditQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidAuditQueryError";
  }
}

interface Cursor {
  ts: string;
  skip: number;
}

function parseCursor(raw: string | undefined): Cursor | undefined {
  if (raw === undefined) return undefined;
  const at = raw.lastIndexOf("~");
  const skip = Number(raw.slice(at + 1));
  if (
    at <= 0 ||
    !Number.isInteger(skip) ||
    skip < 0 ||
    Number.isNaN(Date.parse(raw.slice(0, at)))
  ) {
    throw new InvalidAuditQueryError(`Invalid audit cursor "${raw}"; pass nextCursor unchanged.`);
  }
  return { ts: raw.slice(0, at), skip };
}

function parseTime(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new InvalidAuditQueryError(`${name} must be an ISO-8601 timestamp, got "${value}".`);
  }
  return ms;
}

async function readLines(path: string): Promise<string[]> {
  try {
    return (await readFile(path, "utf8")).split("\n");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function parseRecord(line: string): MutationAuditRecord | undefined {
  if (line.length === 0) return undefined;
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === "object" && "ts" in value
      ? (value as MutationAuditRecord)
      : undefined;
  } catch {
    // A torn trailing line from a crash must not hide the records before it.
    return undefined;
  }
}

export async function queryAuditFiles(
  files: AuditFileSet,
  query: AuditQuery = {}
): Promise<AuditQueryResult> {
  const limit = Math.min(
    Math.max(1, Math.trunc(query.limit ?? DEFAULT_AUDIT_QUERY_LIMIT)),
    MAX_AUDIT_QUERY_LIMIT
  );
  const since = parseTime("since", query.since);
  const until = parseTime("until", query.until);
  const cursor = parseCursor(query.cursor);
  const cursorMs = cursor ? Date.parse(cursor.ts) : undefined;

  const matches: MutationAuditRecord[] = [];
  // Records sharing the cursor timestamp that were already returned.
  let seenAtCursor = 0;
  // Current file first, then .1 (newest rotation) .. .keep (oldest).
  const paths = [
    files.path,
    ...Array.from({ length: files.keep }, (_, i) => `${files.path}.${i + 1}`),
  ];

  for (const path of paths) {
    const lines = await readLines(path);
    for (let i = lines.length - 1; i >= 0; i--) {
      const record = parseRecord(lines[i]);
      if (!record) continue;
      const ms = Date.parse(record.ts);
      if (until !== undefined && ms >= until) continue;
      if (since !== undefined && ms < since) return finish(matches, limit, cursor);
      if (query.actor !== undefined && record.actor !== query.actor) continue;
      if (query.tool !== undefined && record.tool !== query.tool) continue;
      if (query.action !== undefined && record.action !== query.action) continue;
      if (query.outcome !== undefined && record.outcome !== query.outcome) continue;
      if (cursor && cursorMs !== undefined) {
        if (ms > cursorMs) continue;
        // Matching records at the cursor timestamp that earlier pages already returned.
        if (ms === cursorMs && seenAtCursor < cursor.skip) {
          seenAtCursor++;
          continue;
        }
      }
      matches.push(record);
      if (matches.length > limit) return finish(matches, limit, cursor);
    }
  }
  return finish(matches, limit, cursor);
}

function finish(
  matches: MutationAuditRecord[],
  limit: number,
  cursor: Cursor | undefined
): AuditQueryResult {
  const records = matches.slice(0, limit);
  if (matches.length <= limit) return { records };
  const last = records[records.length - 1];
  // Matching records sharing `last.ts` already returned, this page and earlier ones.
  let skip = cursor?.ts === last.ts ? cursor.skip : 0;
  for (const record of records) if (record.ts === last.ts) skip++;
  return { records, nextCursor: `${last.ts}~${skip}` };
}
