import type { NextAction } from "../../../src/domain/contract/actions";
import type {
  Insight,
  InsightEvidence,
  InsightSeverity,
  SuppressedSummary,
} from "../../../src/domain/insights/types";
import { formatDate, formatRelative, humanize, pluralize } from "./format";

/** A recommended call shown as text the reader can copy into their agent. The UI never executes it. */
export interface ToolCallModel {
  tool: string;
  effect: NextAction["effect"];
  reason: string;
  /** MCP `tools/call` params, pretty-printed. */
  text: string;
}

export interface InsightCardModel {
  id: string;
  headline: string;
  severity: InsightSeverity;
  family: string;
  subject: { label: string; url?: string };
  relatedCount: number;
  evidence: string[];
  forecast?: string;
  firstSeen: string;
  status?: string;
  actions: ToolCallModel[];
}

export interface DigestSummary {
  /** Everything visible to the role, not the page size. */
  total: number;
  /** How many of them this page lists. */
  shown: number;
  /** `total` is only a floor: more exist and the server did not count them. */
  atLeast: boolean;
  /** The page lists fewer than exist. */
  paged: boolean;
  bySeverity: Record<InsightSeverity, number>;
  suppressed: number;
  suppressedLine?: string;
}

export function toolCallModel(next: NextAction): ToolCallModel {
  return {
    tool: next.tool,
    effect: next.effect,
    reason: next.reason,
    text: JSON.stringify({ name: next.tool, arguments: next.args }, null, 2),
  };
}

/** "86.5" -> "86.5%" for percent metrics; everything else is printed as the server measured it. */
function evidenceValue(metric: string, value: number | string | boolean): string {
  if (typeof value === "boolean") return value ? "yes" : "no";
  return /(^|_)percent$/.test(metric) ? `${String(value)}%` : String(value);
}

/**
 * One measurement as a reader would say it: "Usage: 86.5% (limit 80%)", "Blocked days: 5 (limit 2)".
 * A metric that counts what is left (`*_remaining`) breaches by falling below its threshold, so its
 * limit reads "alert below".
 */
export function formatEvidence(evidence: InsightEvidence): string {
  const remaining = /(^|_)remaining$/.test(evidence.metric);
  const name = humanize(remaining ? evidence.metric.replace(/_?remaining$/, "") : evidence.metric);
  const label = remaining ? `${name} remaining`.trim() : name;
  let text = `${label}: ${evidenceValue(evidence.metric, evidence.value)}`;
  if (evidence.threshold !== undefined) {
    const threshold = evidenceValue(evidence.metric, evidence.threshold);
    text += remaining ? ` (alert below ${threshold})` : ` (limit ${threshold})`;
  }
  if (evidence.window !== undefined) text += `, over ${evidence.window}`;
  return text;
}

function statusOf(insight: Insight, now: Date): string | undefined {
  if (insight.snooze !== undefined && Date.parse(insight.snooze.until) > now.getTime()) {
    return `Snoozed until ${formatDate(insight.snooze.until)} by ${insight.snooze.by}`;
  }
  if (insight.ack !== undefined) return `Acknowledged by ${insight.ack.by}`;
  return undefined;
}

function forecastOf(insight: Insight): string | undefined {
  const forecast = insight.forecast;
  if (forecast === undefined) return undefined;
  const when =
    forecast.breachAt === undefined ? "" : ` Breach expected ${formatDate(forecast.breachAt)}.`;
  return `${humanize(forecast.confidence)} confidence.${when}`.trim();
}

/** Server order is kept: the digest is already ranked and capped for the role. */
export function toInsightCards(items: readonly Insight[], now: Date): InsightCardModel[] {
  return items.map((insight) => ({
    id: insight.id,
    headline: insight.headline,
    severity: insight.severity,
    family: humanize(insight.family),
    subject: {
      label: insight.subject.title
        ? `${insight.subject.ref} ${insight.subject.title}`
        : insight.subject.ref,
      url: insight.subject.url,
    },
    relatedCount: insight.relatedSubjects.length,
    evidence: insight.evidence.map(formatEvidence),
    forecast: forecastOf(insight),
    firstSeen: formatRelative(insight.firstSeenAt, now),
    status: statusOf(insight, now),
    actions: insight.next.map(toolCallModel),
  }));
}

/**
 * The digest as one honest headline. `total` is everything visible to the role; `shown` is the page.
 * When the page is shorter than the total (or the server says more exist), the headline says so
 * ("showing 10 of 40") instead of presenting the page size as the count.
 */
export function summarizeDigest(digest: {
  items: readonly Insight[];
  suppressed: SuppressedSummary;
  total?: number;
  hasMore?: boolean;
}): DigestSummary {
  const bySeverity: Record<InsightSeverity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const item of digest.items) bySeverity[item.severity] += 1;
  const shown = digest.items.length;
  const total = Math.max(digest.total ?? shown, shown);
  const paged = total > shown || (digest.hasMore === true && digest.total === undefined);
  const types = Object.entries(digest.suppressed.byType).map(([type, count]) =>
    pluralize(count, humanize(type).toLowerCase())
  );
  return {
    total,
    shown,
    // With no reported total, a page that has more behind it is "at least" what is shown.
    atLeast: digest.hasMore === true && digest.total === undefined,
    paged,
    bySeverity,
    suppressed: digest.suppressed.count,
    suppressedLine:
      digest.suppressed.count === 0
        ? undefined
        : `${pluralize(digest.suppressed.count, "item")} hidden because they were acknowledged, snoozed or below the severity floor${types.length > 0 ? ` (${types.join(", ")})` : ""}.`,
  };
}
