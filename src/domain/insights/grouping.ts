import { createHash } from "node:crypto";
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

/** Fewest near-identical insights worth folding into one row. */
export const SIMILAR_GROUP_MIN = 3;
const GROUP_REFS = 3;

/**
 * What an insight says once its subject and numbers are taken out: the lower-cased headline
 * with the subject's title/ref removed and every number replaced by `#`.
 */
export function headlineShape(insight: Insight): string {
  let text = insight.headline.toLowerCase();
  for (const name of [insight.subject.title, insight.subject.ref]) {
    // A bare number or `#12` is normalised with the other digits; removing it could cut a
    // different number in half.
    if (name !== undefined && name.length > 0 && !/^#?\d+$/.test(name)) {
      text = text.split(name.toLowerCase()).join("·");
    }
  }
  return text.replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
}

function clipHeadline(text: string, max = 100): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** One row of the folded list and the member insights it stands for (a lone insight stands for itself). */
export interface SimilarGroup {
  insight: Insight;
  members: Insight[];
}

/** Id of a folded row: the type plus a digest of its sorted member ids, so it names exactly that set. */
function groupRowId(lead: Insight, members: readonly Insight[]): string {
  const digest = createHash("sha1")
    .update(
      members
        .map((m) => m.id)
        .sort()
        .join("\n")
    )
    .digest("hex")
    .slice(0, 12);
  return insightId(lead.type, { kind: lead.subject.kind, ref: `group:${digest}` });
}

/**
 * Folds near-identical insights (same type, same severity, same {@link headlineShape}) into
 * ONE row when at least `min` of them exist: the strongest member leads, `group` carries
 * the count and the refs of the top three, and one next call remains. Score and severity are
 * the lead's (the group maximum). The row's id identifies its member SET (type + digest of
 * the member ids): acking or snoozing a row is acting on each of those members, by their own
 * ids, and a different set is a different id. Smaller families pass through as their own rows.
 * Output order follows first appearance.
 */
export function foldSimilar(
  insights: readonly Insight[],
  min: number = SIMILAR_GROUP_MIN
): SimilarGroup[] {
  const groups = new Map<string, Insight[]>();
  for (const insight of insights) {
    const key = `${insight.type}|${insight.severity}|${headlineShape(insight)}`;
    const members = groups.get(key);
    if (members) members.push(insight);
    else groups.set(key, [insight]);
  }
  const out: SimilarGroup[] = [];
  for (const members of groups.values()) {
    if (members.length < min) {
      for (const member of members) out.push({ insight: member, members: [member] });
      continue;
    }
    const ranked = [...members].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const lead = ranked[0] as Insight;
    const suffix = ` (+${members.length - 1} similar)`;
    out.push({
      members,
      insight: {
        ...lead,
        id: groupRowId(lead, members),
        headline: `${clipHeadline(lead.headline, 100 - suffix.length)}${suffix}`,
        group: {
          count: members.length,
          refs: ranked.slice(0, GROUP_REFS).map((m) => m.subject.ref),
        },
        next: lead.next.slice(0, 1),
      },
    });
  }
  return out;
}

/** {@link foldSimilar} without the member lists. */
export function collapseSimilar(
  insights: readonly Insight[],
  min: number = SIMILAR_GROUP_MIN
): Insight[] {
  return foldSimilar(insights, min).map((g) => g.insight);
}
