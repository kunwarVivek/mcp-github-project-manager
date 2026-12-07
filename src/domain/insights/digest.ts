import { listFromRestPage, restPageFromCursor } from "../contract/paging";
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

/** Highest score first; ties by id so ordering is deterministic. */
export function compareInsights(a: Insight, b: Insight): number {
  return b.score - a.score || a.id.localeCompare(b.id);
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
  const forRole = options.insights.filter(
    (i) =>
      i.roles.includes(role) &&
      (scopeToAgent === undefined || (i.agentIds?.includes(scopeToAgent) ?? false))
  );

  const visible: Insight[] = [];
  const dropped: Insight[] = [];
  for (const insight of forRole) {
    const hidden =
      isInsightSuppressed(insight, state, now, role) ||
      (options.minSeverity !== undefined &&
        !meetsMinSeverity(insight.severity, options.minSeverity));
    (hidden ? dropped : visible).push(insight);
  }
  visible.sort(compareInsights);
  const perPage = Math.max(1, limit);
  const page = restPageFromCursor(options.cursor);
  const start = (page - 1) * perPage;
  const kept = visible.slice(start, start + perPage);
  const paging = listFromRestPage(kept, {
    page,
    perPage,
    hasNext: start + perPage < visible.length,
    total: visible.length,
  });

  const byType: Record<string, number> = {};
  for (const insight of dropped) byType[insight.type] = (byType[insight.type] ?? 0) + 1;

  return {
    role,
    generatedAt: now.toISOString(),
    items: kept.map((i) => annotateInsight(i, state, role)),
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
