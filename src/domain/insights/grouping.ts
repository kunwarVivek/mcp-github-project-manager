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
 * the count and the ref of EVERY member (strongest first, so a reader can tell which of
 * its items the row stands for), and one next call remains: the lead's. Score and severity are
 * the lead's (the group maximum). The row's id identifies its member SET (type + digest of
 * the member ids): acking or snoozing a row is acting on each of those members, by their own
 * ids, and a different set is a different id. Smaller families pass through as their own rows.
 * Output order follows first appearance. A family is as large as its detector's
 * `maxInsightsPerType`, so listing every ref stays bounded.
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
          refs: ranked.map((m) => m.subject.ref),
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

const REPO_PREFIX = /^(.+)#\d+$/;
const REPO_URL = /github\.com\/([^/\s]+\/[^/\s]+)/i;

/** The repo an insight belongs to when its subject ref (`owner/repo#12`) or url says so; `""` = not stated. */
function projectKeyOf(insight: Insight): string {
  const fromRef = REPO_PREFIX.exec(insight.subject.ref)?.[1];
  const fromUrl =
    insight.subject.url === undefined ? undefined : REPO_URL.exec(insight.subject.url)?.[1];
  return (fromRef ?? fromUrl ?? "").toLowerCase();
}

function sameProject(a: Insight, b: Insight): boolean {
  const ka = projectKeyOf(a);
  const kb = projectKeyOf(b);
  return ka === "" || kb === "" || ka === kb;
}

function agentRefsOf(insight: Insight): Set<string> {
  const ids = new Set<string>(insight.agentIds ?? []);
  if (insight.subject.kind === "agent") ids.add(insight.subject.ref);
  for (const action of insight.next) {
    const agentId = action.args.agentId;
    if (typeof agentId === "string") ids.add(agentId);
  }
  return ids;
}

/** Whether `insight` is a symptom of `root`'s cause (root is `budget_exhausted` or `blocked_chain`). */
function isSymptomOf(root: Insight, insight: Insight): boolean {
  if (root.id === insight.id || !sameProject(root, insight)) return false;
  if (root.type === "budget_exhausted" && root.subject.kind === "agent") {
    if (insight.type === "agent_blocked") {
      return insight.subject.kind === "agent" && sameSubject(insight.subject, root.subject);
    }
    if (insight.type === "claim_without_progress") {
      return agentRefsOf(insight).has(root.subject.ref);
    }
    return false;
  }
  if (root.type === "blocked_chain" && insight.type === "milestone_at_risk") {
    return (
      insight.evidence.some(
        (e) =>
          e.metric === "root_cause" &&
          String(e.value).toLowerCase() === root.subject.ref.toLowerCase()
      ) || insight.relatedSubjects.some((s) => sameSubject(s, root.subject))
    );
  }
  return false;
}

/**
 * Folds insights that share a root cause ACROSS types into the root insight: a
 * `budget_exhausted` agent absorbs its `agent_blocked` / `claim_without_progress`; a
 * `blocked_chain` root absorbs the `milestone_at_risk` evidencing it (evidence
 * `root_cause` = the root's ref, or the root among its related subjects). Nothing is
 * dropped: the root lists every folded id in `foldedIds` and their subjects in
 * `relatedSubjects`, takes the maximum score/severity and the union of roles, so the
 * folded insight's audience still sees the cause. Never folds across known-different
 * repos. Pure, deterministic (member order by id) and idempotent; output keeps input order.
 */
export function collapseByCause(insights: readonly Insight[]): Insight[] {
  const roots = insights
    .filter((i) => i.type === "budget_exhausted" || i.type === "blocked_chain")
    .sort((a, b) => a.id.localeCompare(b.id));
  const absorbedBy = new Map<string, Insight[]>();
  for (const insight of insights) {
    const root = roots.find((r) => isSymptomOf(r, insight));
    if (root === undefined) continue;
    const list = absorbedBy.get(root.id) ?? [];
    list.push(insight);
    absorbedBy.set(root.id, list);
  }
  if (absorbedBy.size === 0) return [...insights];

  const absorbed = new Set<string>();
  for (const list of absorbedBy.values()) for (const m of list) absorbed.add(m.id);

  const rank = { critical: 3, high: 2, medium: 1, low: 0 } as const;
  return insights
    .filter((i) => !absorbed.has(i.id))
    .map((insight) => {
      const members = absorbedBy.get(insight.id)?.sort((a, b) => a.id.localeCompare(b.id));
      if (members === undefined) return insight;
      const related: InsightSubject[] = [...insight.relatedSubjects];
      const ids = new Set(insight.foldedIds ?? []);
      let score = insight.score;
      let severity = insight.severity;
      const roles = new Set(insight.roles);
      for (const member of members) {
        ids.add(member.id);
        for (const id of member.foldedIds ?? []) ids.add(id);
        for (const subject of [member.subject, ...member.relatedSubjects]) {
          if (
            !sameSubject(subject, insight.subject) &&
            !related.some((r) => sameSubject(r, subject))
          ) {
            related.push(subject);
          }
        }
        score = Math.max(score, member.score);
        if (rank[member.severity] > rank[severity]) severity = member.severity;
        for (const role of member.roles) roles.add(role);
      }
      return {
        ...insight,
        score,
        severity,
        roles: insight.roles.concat([...roles].filter((r) => !insight.roles.includes(r))),
        relatedSubjects: related,
        foldedIds: [...ids].sort(),
      };
    });
}
