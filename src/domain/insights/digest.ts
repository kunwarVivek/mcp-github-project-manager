import { listFromRestPage, restPageFromCursor } from "../contract/paging";
import { foldSimilar } from "./grouping";
import { meetsMinSeverity } from "./scoring";
import { annotateInsight, emptyInsightState, isInsightSuppressed } from "./state";
import type {
  AttentionDigest,
  Insight,
  InsightRole,
  InsightSeverity,
  InsightStateDocument,
} from "./types";

export const DEFAULT_DIGEST_LIMIT = 10;

/** `insight` as `role` reads it: that role's own calls in place of `next`, and no `nextByRole`. */
export function insightForRole(insight: Insight, role: InsightRole): Insight {
  const { nextByRole, ...rest } = insight;
  const own = nextByRole?.[role];
  return own === undefined ? rest : { ...rest, next: own };
}

/** Highest score first; ties by age (longest-standing first), then id so ordering is deterministic. */
export function compareInsights(a: Insight, b: Insight): number {
  return (
    b.score - a.score ||
    Date.parse(a.firstSeenAt) - Date.parse(b.firstSeenAt) ||
    a.id.localeCompare(b.id)
  );
}

export interface BuildDigestOptions {
  role: InsightRole;
  insights: readonly Insight[];
  now: Date;
  limit?: number;
  /** `pageInfo.nextCursor` of the previous page; omitted, the first page. */
  cursor?: string;
  minSeverity?: InsightSeverity;
  state?: InsightStateDocument;
  /**
   * Narrows a `worker` digest to the insights that name this agent (their claim, their
   * PR, their budget). Ignored for other roles, whose insights are not about one agent.
   */
  agentId?: string;
}

/**
 * Builds the role-scoped attention list: insights for the role, minus those hidden
 * by ack/snooze or below the minimum severity, ranked, one page of `limit`. What ack, snooze
 * and minSeverity hid is counted in `suppressed` (by type); the rest of the ranking is reached
 * with `cursor` (`pageInfo`) — never hidden silently. Insights not
 * addressed to the role are simply out of scope and not counted.
 */
export function buildAttentionDigest(options: BuildDigestOptions): AttentionDigest {
  const { role, now } = options;
  const limit = options.limit ?? DEFAULT_DIGEST_LIMIT;
  const state = options.state ?? emptyInsightState(now);
  const scopeToAgent = role === "worker" ? options.agentId : undefined;
  const forRole = options.insights
    .filter(
      (i) =>
        i.roles.includes(role) &&
        (scopeToAgent === undefined || (i.agentIds?.includes(scopeToAgent) ?? false))
    )
    .map((i) => insightForRole(i, role));

  const visible: Insight[] = [];
  const dropped: Insight[] = [];
  for (const insight of forRole) {
    const hidden =
      isInsightSuppressed(insight, state, now, role) ||
      (options.minSeverity !== undefined &&
        !meetsMinSeverity(insight.severity, options.minSeverity));
    (hidden ? dropped : visible).push(insight);
  }
  // Fold only what is still visible: acked/snoozed members leave, and the group re-forms
  // from the rest (a new member is never hidden by an earlier ack of its look-alikes).
  const folded = foldSimilar(visible);
  // The age that breaks a score tie is the one the reader sees: the persisted first-seen time
  // (the earliest of a group's members), not the detector's `now`.
  const firstSeenOf = new Map<string, string>();
  const rows = folded.map(({ insight, members }) => {
    const seen = (insight.group === undefined ? [insight] : members)
      .map((m) => state.firstSeen[m.id])
      .filter((t): t is string => t !== undefined)
      .sort();
    const firstSeenAt = seen[0] ?? insight.firstSeenAt;
    firstSeenOf.set(insight.id, firstSeenAt);
    return { ...insight, firstSeenAt };
  });
  rows.sort(compareInsights);
  const perPage = Math.max(1, limit);
  const page = restPageFromCursor(options.cursor);
  const start = (page - 1) * perPage;
  const kept = rows.slice(start, start + perPage);
  const paging = listFromRestPage(kept, {
    page,
    perPage,
    hasNext: start + perPage < rows.length,
    total: rows.length,
  });

  const byType: Record<string, number> = {};
  for (const insight of dropped) byType[insight.type] = (byType[insight.type] ?? 0) + 1;

  return {
    role,
    generatedAt: now.toISOString(),
    items: kept.map((row) => {
      const annotated = annotateInsight(row, state, role, now);
      return { ...annotated, firstSeenAt: firstSeenOf.get(row.id) ?? annotated.firstSeenAt };
    }),
    pageInfo: paging.pageInfo,
    ...(paging.total === undefined ? {} : { total: paging.total }),
    suppressed: { count: dropped.length, byType },
  };
}

export function countBySeverity(insights: readonly Insight[]): Record<InsightSeverity, number> {
  const counts: Record<InsightSeverity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const insight of insights) counts[insight.severity] += 1;
  return counts;
}
