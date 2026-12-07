import { INSIGHT_FAMILY_BY_TYPE, type InsightSubject, type InsightType } from "./types";

/**
 * Stable insight id: `type:kind:ref`, lower-cased and whitespace-trimmed, so the
 * same problem on the same subject is the same insight across runs (dedupe, ack,
 * snooze, first-seen). Independent of score, headline or time.
 */
export function insightId(
  type: InsightType,
  subject: Pick<InsightSubject, "kind" | "ref">
): string {
  return `${type}:${subject.kind}:${subject.ref.trim().toLowerCase()}`;
}

export function isInsightType(value: string): value is InsightType {
  return Object.hasOwn(INSIGHT_FAMILY_BY_TYPE, value);
}
