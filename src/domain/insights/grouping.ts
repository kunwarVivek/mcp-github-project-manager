import { insightId } from "./identity";
import type { Insight, InsightSubject } from "./types";

/**
 * Cause edges: `causes.get(x) === y` means "x is caused by / blocked by y".
 * Follows the chain to the root; stops at a cycle (returns the node where the
 * cycle was detected, deterministically the smallest ref on the cycle).
 */
export function resolveRootCause(ref: string, causes: ReadonlyMap<string, string>): string {
  const path = [ref];
  let current = ref;
  for (;;) {
    const next = causes.get(current);
    if (next === undefined) return current;
    const at = path.indexOf(next);
    if (at !== -1) return path.slice(at).reduce((a, b) => (a.localeCompare(b) <= 0 ? a : b));
    path.push(next);
    current = next;
  }
}

function sameSubject(a: InsightSubject, b: InsightSubject): boolean {
  return a.kind === b.kind && a.ref.toLowerCase() === b.ref.toLowerCase();
}

/**
 * Collapses insights of the same type whose subjects share a root cause into ONE
 * insight (N items blocked by one issue -> one insight on the root). The lead is
 * the member whose subject is the root, else the member with the smallest id;
 * it gains the others as `relatedSubjects`; score and severity are the group
 * maximum. The group's id is derived from the root, so it stays stable while
 * member scores change (an ack on the group is never orphaned). Insights
 * without a shared root pass through unchanged.
 * Output order follows first appearance of each group.
 */
export function collapseByRootCause(
  insights: readonly Insight[],
  causes: ReadonlyMap<string, string>
): Insight[] {
  const groups = new Map<string, { root: string; members: Insight[] }>();
  for (const insight of insights) {
    const root = resolveRootCause(insight.subject.ref, causes);
    const key = `${insight.type}|${insight.subject.kind}|${root}`;
    const group = groups.get(key);
    if (group) group.members.push(insight);
    else groups.set(key, { root, members: [insight] });
  }

  const out: Insight[] = [];
  for (const { root, members } of groups.values()) {
    if (members.length === 1) {
      out.push(members[0] as Insight);
      continue;
    }
    const byScore = [...members].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const byId = [...members].sort((a, b) => a.id.localeCompare(b.id));
    const lead = (members.find((m) => m.subject.ref === root) ?? byId[0]) as Insight;
    const top = byScore[0] as Insight;
    const related: InsightSubject[] = [...lead.relatedSubjects];
    for (const member of members) {
      if (member === lead) continue;
      for (const subject of [member.subject, ...member.relatedSubjects]) {
        if (!sameSubject(subject, lead.subject) && !related.some((r) => sameSubject(r, subject))) {
          related.push(subject);
        }
      }
    }
    out.push({
      ...lead,
      id: insightId(lead.type, { ...lead.subject, ref: root }),
      score: top.score,
      severity: top.severity,
      relatedSubjects: related,
    });
  }
  return out;
}
