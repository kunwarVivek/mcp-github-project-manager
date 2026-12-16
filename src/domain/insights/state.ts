import { hasWorsened } from "./scoring";
import type {
  Insight,
  InsightAck,
  InsightRole,
  InsightSnooze,
  InsightStateDocument,
} from "./types";

/**
 * Key of an ack/snooze in the state document. A role-scoped entry is keyed
 * `role|insightId` (insight ids always start with the type name, so the two key
 * shapes cannot collide); an entry without a role keeps the plain insight id it
 * had before roles existed and hides the insight for every role.
 */
export function stateKey(insightId: string, role?: InsightRole): string {
  return role === undefined ? insightId : `${role}|${insightId}`;
}

export function emptyInsightState(now: Date): InsightStateDocument {
  return { version: 1, updatedAt: now.toISOString(), firstSeen: {}, acks: {}, snoozes: {} };
}

/** Whether an ack still hides its insight: it has no expiry, or the expiry is in the future. */
export function isAckActive(ack: InsightAck, now: Date): boolean {
  return ack.expiresAt === undefined || Date.parse(ack.expiresAt) > now.getTime();
}

/**
 * Records an ack. `ttlHours` (the caller resolves the policy default) sets `expiresAt` that
 * many hours from `now`; omitted, the ack never expires. A non-positive or non-finite TTL throws.
 */
export function applyAck(
  state: InsightStateDocument,
  ack: Omit<InsightAck, "at" | "expiresAt"> & { at?: string; ttlHours?: number },
  now: Date
): InsightStateDocument {
  const { ttlHours, ...rest } = ack;
  if (ttlHours !== undefined && !(Number.isFinite(ttlHours) && ttlHours > 0)) {
    throw new RangeError("ack.ttlHours must be a positive number");
  }
  const full: InsightAck = {
    ...rest,
    at: ack.at ?? now.toISOString(),
    ...(ttlHours !== undefined
      ? { expiresAt: new Date(now.getTime() + ttlHours * 3_600_000).toISOString() }
      : {}),
  };
  return {
    ...state,
    updatedAt: now.toISOString(),
    acks: { ...state.acks, [stateKey(ack.insightId, ack.role)]: full },
  };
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
    snoozes: { ...state.snoozes, [stateKey(snooze.insightId, snooze.role)]: full },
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
 * Drops state for insights that are resolved (no longer raised) and acks and snoozes that
 * expired, so the document cannot grow without bound and a recurrence is "new".
 */
export function pruneInsightState(
  state: InsightStateDocument,
  activeIds: ReadonlySet<string>,
  now: Date
): InsightStateDocument {
  const keep = <V>(
    record: Record<string, V>,
    idOf: (key: string, v: V) => string,
    extra?: (v: V) => boolean
  ): Record<string, V> =>
    Object.fromEntries(
      Object.entries(record).filter(([k, v]) => activeIds.has(idOf(k, v)) && (extra?.(v) ?? true))
    );
  return {
    ...state,
    updatedAt: now.toISOString(),
    firstSeen: keep(state.firstSeen, (id) => id),
    acks: keep(
      state.acks,
      (_k, a) => a.insightId,
      (a) => isAckActive(a, now)
    ),
    snoozes: keep(
      state.snoozes,
      (_k, s) => s.insightId,
      (s) => Date.parse(s.until) > now.getTime()
    ),
  };
}

/**
 * The ack/snooze entries that apply to a reader. With a `role`, that role's own entry
 * and any role-less (legacy) entry; without one (the push feed, which serves every
 * role), only role-less entries, so one role's acknowledgement never silences the others.
 */
function entryFor<V>(
  record: Record<string, V>,
  insightId: string,
  role: InsightRole | undefined
): V[] {
  const found = [record[stateKey(insightId)]];
  if (role !== undefined) found.push(record[stateKey(insightId, role)]);
  return found.filter((v): v is V => v !== undefined);
}

/**
 * Whether the persisted state hides this insight now for `role`: an active snooze or an
 * unexpired ack hides it, unless its score worsened by the resurface delta since.
 */
export function isInsightSuppressed(
  insight: Insight,
  state: InsightStateDocument,
  now: Date,
  role?: InsightRole
): boolean {
  const snoozed = entryFor(state.snoozes, insight.id, role).some(
    (s) => Date.parse(s.until) > now.getTime() && !hasWorsened(s.scoreAtSnooze, insight.score)
  );
  if (snoozed) return true;
  return entryFor(state.acks, insight.id, role).some(
    (a) => isAckActive(a, now) && !hasWorsened(a.scoreAtAck, insight.score)
  );
}

/** Copies state onto the insight (`firstSeenAt`, `ack`, `snooze`) for output, as `role` sees it. */
export function annotateInsight(
  insight: Insight,
  state: InsightStateDocument,
  role?: InsightRole,
  now?: Date
): Insight {
  const [ack] = entryFor(state.acks, insight.id, role)
    .filter((a) => now === undefined || isAckActive(a, now))
    .reverse();
  const [snooze] = entryFor(state.snoozes, insight.id, role).reverse();
  return {
    ...insight,
    firstSeenAt: state.firstSeen[insight.id] ?? insight.firstSeenAt,
    ...(ack ? { ack } : {}),
    ...(snooze ? { snooze } : {}),
  };
}
