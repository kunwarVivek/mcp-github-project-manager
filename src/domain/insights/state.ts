import { hasWorsened } from "./scoring";
import type { Insight, InsightAck, InsightSnooze, InsightStateDocument } from "./types";

export function emptyInsightState(now: Date): InsightStateDocument {
  return { version: 1, updatedAt: now.toISOString(), firstSeen: {}, acks: {}, snoozes: {} };
}

export function applyAck(
  state: InsightStateDocument,
  ack: Omit<InsightAck, "at"> & { at?: string },
  now: Date
): InsightStateDocument {
  const full: InsightAck = { ...ack, at: ack.at ?? now.toISOString() };
  return { ...state, updatedAt: now.toISOString(), acks: { ...state.acks, [ack.insightId]: full } };
}

export function applySnooze(
  state: InsightStateDocument,
  snooze: Omit<InsightSnooze, "at"> & { at?: string },
  now: Date
): InsightStateDocument {
  if (Date.parse(snooze.until) <= now.getTime()) {
    throw new RangeError("snooze.until must be in the future");
  }
  const full: InsightSnooze = { ...snooze, at: snooze.at ?? now.toISOString() };
  return {
    ...state,
    updatedAt: now.toISOString(),
    snoozes: { ...state.snoozes, [snooze.insightId]: full },
  };
}

/** Records first-seen for ids not yet known; never overwrites an earlier time. */
export function recordFirstSeen(
  state: InsightStateDocument,
  ids: readonly string[],
  now: Date
): InsightStateDocument {
  const fresh = ids.filter((id) => state.firstSeen[id] === undefined);
  if (fresh.length === 0) return state;
  const firstSeen = { ...state.firstSeen };
  for (const id of fresh) firstSeen[id] = now.toISOString();
  return { ...state, updatedAt: now.toISOString(), firstSeen };
}

/**
 * Drops state for insights that are resolved (no longer raised) and snoozes that
 * expired, so the document cannot grow without bound and a recurrence is "new".
 */
export function pruneInsightState(
  state: InsightStateDocument,
  activeIds: ReadonlySet<string>,
  now: Date
): InsightStateDocument {
  const keep = <V>(record: Record<string, V>, extra?: (v: V) => boolean): Record<string, V> =>
    Object.fromEntries(
      Object.entries(record).filter(([id, v]) => activeIds.has(id) && (extra?.(v) ?? true))
    );
  return {
    ...state,
    updatedAt: now.toISOString(),
    firstSeen: keep(state.firstSeen),
    acks: keep(state.acks),
    snoozes: keep(state.snoozes, (s) => Date.parse(s.until) > now.getTime()),
  };
}

/**
 * Whether the persisted state hides this insight now: an active snooze or an ack
 * hides it, unless its score worsened by the resurface delta since.
 */
export function isInsightSuppressed(
  insight: Insight,
  state: InsightStateDocument,
  now: Date
): boolean {
  const snooze = state.snoozes[insight.id];
  if (
    snooze &&
    Date.parse(snooze.until) > now.getTime() &&
    !hasWorsened(snooze.scoreAtSnooze, insight.score)
  ) {
    return true;
  }
  const ack = state.acks[insight.id];
  return ack !== undefined && !hasWorsened(ack.scoreAtAck, insight.score);
}

/** Copies state onto the insight (`firstSeenAt`, `ack`, `snooze`) for output. */
export function annotateInsight(insight: Insight, state: InsightStateDocument): Insight {
  const ack = state.acks[insight.id];
  const snooze = state.snoozes[insight.id];
  return {
    ...insight,
    firstSeenAt: state.firstSeen[insight.id] ?? insight.firstSeenAt,
    ...(ack ? { ack } : {}),
    ...(snooze ? { snooze } : {}),
  };
}
