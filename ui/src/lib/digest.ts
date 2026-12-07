import type { NextAction } from "../../../src/domain/contract/actions";
import type {
  Insight,
  InsightEvidence,
  InsightSeverity,
  SuppressedSummary,
} from "../../../src/domain/insights/types";
import { formatDate, formatRelative, humanize } from "./format";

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
  score: number;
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
  total: number;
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

export function formatEvidence(evidence: InsightEvidence): string {
  const value =
    typeof evidence.value === "boolean" ? (evidence.value ? "yes" : "no") : String(evidence.value);
  const parts = [`${humanize(evidence.metric)}: ${value}`];
  if (evidence.threshold !== undefined) parts.push(`limit ${String(evidence.threshold)}`);
  if (evidence.window !== undefined) parts.push(`over ${evidence.window}`);
  return parts.join(", ");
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
    score: Math.round(insight.score),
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

export function summarizeDigest(digest: {
  items: readonly Insight[];
  suppressed: SuppressedSummary;
}): DigestSummary {
  const bySeverity: Record<InsightSeverity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const item of digest.items) bySeverity[item.severity] += 1;
  const types = Object.entries(digest.suppressed.byType).map(
    ([type, count]) => `${count} ${humanize(type).toLowerCase()}`
  );
  return {
    total: digest.items.length,
    bySeverity,
    suppressed: digest.suppressed.count,
    suppressedLine:
      digest.suppressed.count === 0
        ? undefined
        : `${digest.suppressed.count} lower-ranked or acknowledged item${digest.suppressed.count === 1 ? "" : "s"} not shown (${types.join(", ")}).`,
  };
}
