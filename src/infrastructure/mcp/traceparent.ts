/**
 * W3C Trace Context `traceparent` carried in a request's `_meta`.
 *
 * MCP 2026-07-28 lets a client attach `traceparent` to any request so the
 * server's work joins the caller's distributed trace. Here the trace id becomes
 * the call's correlation id, so logs, the mutation audit log and spans of one
 * tool call can be joined to the caller's trace.
 */

export const TRACEPARENT_META_KEY = "traceparent";

export interface TraceParent {
  /** The header exactly as received (lower-cased). */
  header: string;
  /** 32 lowercase hex characters, never all zero. */
  traceId: string;
  /** 16 lowercase hex characters, never all zero. */
  parentId: string;
  sampled: boolean;
}

// version 00 layout; higher versions may append fields but keep this prefix.
const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-.*)?$/;

/** Parses a `traceparent` value; undefined for anything malformed (never throws). */
export function parseTraceparent(value: unknown): TraceParent | undefined {
  if (typeof value !== "string") return undefined;
  const header = value.trim().toLowerCase();
  const match = TRACEPARENT.exec(header);
  if (!match) return undefined;
  const [, version, traceId, parentId, flags] = match;
  if (version === "ff") return undefined;
  // version 00 is exactly four fields; trailing data is only legal from 01 up.
  if (version === "00" && header.length !== 55) return undefined;
  if (/^0+$/.test(traceId) || /^0+$/.test(parentId)) return undefined;
  return { header, traceId, parentId, sampled: (Number.parseInt(flags, 16) & 1) === 1 };
}

/** The `traceparent` of a request's `_meta`, when present and well-formed. */
export function traceparentFromMeta(meta: unknown): TraceParent | undefined {
  if (typeof meta !== "object" || meta === null) return undefined;
  return parseTraceparent((meta as Record<string, unknown>)[TRACEPARENT_META_KEY]);
}
