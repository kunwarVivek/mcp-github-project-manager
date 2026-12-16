import { type AuditRecord, type AuditSummary, buildAuditSummary } from "../../domain/briefs/ops";

/** The slice of a mutation audit record the summary reads. */
export interface AuditLogRecord {
  ts: string;
  actor: string;
  tool: string;
  action: string;
  outcome: "success" | "error";
  error?: string;
}

/** The read path of the mutation audit log (`MutationAuditLog.query` satisfies it). */
export interface AuditLogReader {
  readonly enabled: boolean;
  /** Newest first, paged by `nextCursor`. */
  query(query: {
    since?: string;
    until?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ records: AuditLogRecord[]; nextCursor?: string }>;
}

export interface AuditSummaryOptions {
  /** Inclusive lower bound, ISO-8601. Default: the oldest record read. */
  since?: string;
  /** Exclusive upper bound, ISO-8601. Default: now. */
  until?: string;
  /** Most records to read, newest first. Default 2000, at most 20000. */
  limit?: number;
}

export const DEFAULT_AUDIT_SUMMARY_LIMIT = 2000;
export const MAX_AUDIT_SUMMARY_LIMIT = 20_000;
const PAGE_SIZE = 500;

/**
 * The audit log stores an error as one of three shapes: the policy gates write
 * `PolicyDenied: <reason>`; a typed refusal (`ActionOutcome` with `ok: false`) writes its
 * bare code (`MILESTONE_HAS_OPEN_ITEMS`); a thrown error writes its free-text message.
 */
const REFUSAL_CODE = "PolicyDenied";
const LEADING_CODE = /^([A-Z][A-Za-z0-9_]*):/;
const BARE_CODE = /^[A-Z][A-Za-z0-9_]*$/;

/** Reads an audit record's error text as a `{ refused | error, code }` outcome. */
export function classifyAuditRecord(record: AuditLogRecord): AuditRecord {
  const base = { actor: record.actor, tool: record.tool, action: record.action };
  if (record.outcome === "success") return { ...base, outcome: "ok" };
  const text = record.error?.trim();
  const code =
    text === undefined ? undefined : (LEADING_CODE.exec(text)?.[1] ?? BARE_CODE.exec(text)?.[0]);
  return {
    ...base,
    outcome: code === REFUSAL_CODE ? "refused" : "error",
    code: code ?? "Error",
  };
}

/**
 * AuditSummaryService: counts the mutation audit log by actor and tool and
 * ranks the most frequent refusals and errors, so an operator sees what
 * happened and what failed without paging through records.
 */
export class AuditSummaryService {
  constructor(
    private readonly log: AuditLogReader,
    private readonly now: () => Date = () => new Date()
  ) {}

  async summarize(options: AuditSummaryOptions = {}): Promise<AuditSummary> {
    const max = Math.min(options.limit ?? DEFAULT_AUDIT_SUMMARY_LIMIT, MAX_AUDIT_SUMMARY_LIMIT);
    const records: AuditRecord[] = [];
    let oldest: string | undefined;
    let truncated = false;
    let cursor: string | undefined;
    do {
      const page = await this.log.query({
        since: options.since,
        until: options.until,
        limit: Math.min(PAGE_SIZE, max - records.length),
        cursor,
      });
      for (const record of page.records) {
        records.push(classifyAuditRecord(record));
        oldest = record.ts;
      }
      cursor = page.nextCursor;
      truncated = cursor !== undefined && records.length >= max;
    } while (cursor !== undefined && records.length < max);

    const to = options.until ?? this.now().toISOString();
    // A capped read covers only the newest records, so the window starts at the oldest one read.
    const from = truncated ? (oldest ?? to) : (options.since ?? oldest ?? options.until ?? to);
    return buildAuditSummary(records, { from, to });
  }
}
