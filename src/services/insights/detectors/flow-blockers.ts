import { classifySnapshotFleet } from "../../../domain/insights/fleet-health";
import { resolveRootCause } from "../../../domain/insights/grouping";
import { urgencyFromAge } from "../../../domain/insights/scoring";
import type { ProjectSnapshot, SnapshotItem } from "../../../domain/insights/snapshot";
import type { Insight, InsightSubject } from "../../../domain/insights/types";
import { isWorkContainer } from "../../agent/ClaimableWork";
import type { Detector } from "./policy";
import {
  buildInsight,
  daysSince,
  isInProgress,
  isOpen,
  isReady,
  issueRef,
  issueSubject,
  itemsCompleteness,
  openBlockers,
  projectSubject,
  ratio,
  round,
  toolCall,
  topBy,
} from "./support";

/**
 * Cause edges for root-cause grouping: `#blocked -> #blocker` (the lowest-numbered
 * open blocker, so the choice is deterministic). Closed blockers are not causes.
 */
export function blockedByEdges(snapshot: ProjectSnapshot): Map<string, string> {
  const edges = new Map<string, string>();
  for (const item of snapshot.items) {
    if (!isOpen(item)) continue;
    const blockers = openBlockers(item);
    if (blockers.length === 0) continue;
    edges.set(issueRef(item.number), issueRef(Math.min(...blockers)));
  }
  return edges;
}

/**
 * The open items of one milestone that wait on an open blocker, grouped by the root of their
 * chain (the same root `blocked_chain` names as its subject): root ref -> blocked item numbers.
 */
export function milestoneBlockedRoots(
  snapshot: ProjectSnapshot,
  edges: ReadonlyMap<string, string>,
  milestoneNumber: number
): Map<string, number[]> {
  const roots = new Map<string, number[]>();
  for (const item of snapshot.items) {
    if (!isOpen(item) || item.milestoneNumber !== milestoneNumber) continue;
    const ref = issueRef(item.number);
    if (!edges.has(ref)) continue;
    const root = resolveRootCause(ref, edges);
    roots.set(root, [...(roots.get(root) ?? []), item.number]);
  }
  return roots;
}

/** The root that blocks the most of a milestone's items (ties: the lowest issue number). */
export function dominantBlockedRoot(roots: ReadonlyMap<string, number[]>): string | undefined {
  let best: { root: string; count: number } | undefined;
  for (const [root, items] of roots) {
    if (
      best === undefined ||
      items.length > best.count ||
      (items.length === best.count && Number(root.slice(1)) < Number(best.root.slice(1)))
    ) {
      best = { root, count: items.length };
    }
  }
  return best?.root;
}

function numberOf(ref: string): number {
  return Number(ref.slice(1));
}

/**
 * Open items waiting on open blockers, one insight per ROOT blocker (the issue that, once
 * done, frees the chain). The root is the subject; the waiting items are `relatedSubjects`.
 */
export const detectBlockedChain: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const edges = blockedByEdges(snapshot);
  const byNumber = new Map(snapshot.items.map((i) => [i.number, i]));
  const groups = new Map<string, SnapshotItem[]>();
  for (const item of snapshot.items) {
    const ref = issueRef(item.number);
    if (!edges.has(ref)) continue;
    const root = resolveRootCause(ref, edges);
    groups.set(root, [...(groups.get(root) ?? []), item]);
  }

  const out: Insight[] = [];
  for (const [root, blocked] of groups) {
    const rootNumber = numberOf(root);
    const rootItem = byNumber.get(rootNumber);
    const subject: InsightSubject = rootItem
      ? issueSubject(rootItem)
      : { kind: "issue", ref: root };
    const idleDays = Math.max(...blocked.map((i) => daysSince(i.updatedAt, now)));
    out.push(
      buildInsight(
        {
          type: "blocked_chain",
          subject,
          impact: 0.4 + 0.6 * ratio(blocked.length - 1, 5),
          urgency: 0.4 + 0.6 * ratio(idleDays, t.stalledItemDays * 2),
          confidence: 0.9,
          headline: `${root} blocks ${blocked.length} open item${blocked.length === 1 ? "" : "s"}`,
          evidence: [
            { metric: "blocked_items", value: blocked.length },
            { metric: "idle_days", value: round(idleDays, 1), threshold: t.stalledItemDays },
            ...(rootItem
              ? [{ metric: "root_state", value: rootItem.status ?? rootItem.state }]
              : []),
          ],
          related: blocked.slice(0, 20).map(issueSubject),
          roles: ["pm", "em", "orchestrator"],
          next: [
            toolCall(
              "manage_issues",
              { action: "get", issueId: String(rootNumber) },
              "read",
              "Open the root blocker: it must finish (or be descoped) first"
            ),
            toolCall(
              "manage_issues",
              {
                action: "list_dependencies",
                issueId: String(rootNumber),
                dependencyDirection: "blocked_by",
              },
              "read",
              "See what the root blocker itself waits on"
            ),
          ],
        },
        policy,
        now
      )
    );
  }
  return out;
};

/** In-progress work nobody has touched, with no agent claim and no open blocker to explain it. */
export const detectStalledItem: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const stalled = snapshot.items
    .filter(
      (i) =>
        isInProgress(i) &&
        i.claimedBy === undefined &&
        openBlockers(i).length === 0 &&
        daysSince(i.updatedAt, now) > t.stalledItemDays
    )
    .map((item) => ({ item, ageDays: daysSince(item.updatedAt, now) }));

  return topBy(stalled, (s) => s.ageDays, t.maxInsightsPerType).map(({ item, ageDays }) =>
    buildInsight(
      {
        type: "stalled_item",
        subject: issueSubject(item),
        impact: 0.4 + 0.6 * ratio(ageDays / t.stalledItemDays - 1, 3),
        urgency: urgencyFromAge(ageDays / t.stalledItemDays - 1),
        confidence: 0.75 * itemsCompleteness(snapshot),
        headline: `#${item.number} in progress but untouched for ${Math.floor(ageDays)}d`,
        evidence: [
          { metric: "idle_days", value: round(ageDays, 1), threshold: t.stalledItemDays },
          { metric: "status", value: item.status ?? "unknown" },
        ],
        roles: ["em", "pm"],
        next: [
          toolCall(
            "manage_issues",
            { action: "get", issueId: String(item.number) },
            "read",
            "Read the issue before chasing"
          ),
          toolCall(
            "manage_issues",
            {
              action: "create_comment",
              issueNumber: item.number,
              body: `Status check: no activity for ${Math.floor(ageDays)} days while In Progress. Is this still being worked on, or blocked?`,
            },
            "write",
            "Ask the owner for a status update"
          ),
        ],
      },
      policy,
      now
    )
  );
};

/** Ready, unblocked, unassigned work waiting while agents sit idle (or waiting too long). */
export const detectUnownedReadyWork: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  // Containers (epic/PRD, or a parent of open items) are not claimable work: their sub-issues are.
  const openParents = new Set(
    snapshot.items.flatMap((i) =>
      i.state === "open" && i.parentNumber !== undefined ? [i.parentNumber] : []
    )
  );
  const ready = snapshot.items.filter(
    (i) =>
      isReady(i) &&
      !isWorkContainer({
        labels: i.labels,
        issueType: i.issueType,
        openSubIssues: openParents.has(i.number) ? 1 : 0,
      }) &&
      i.assignees.length === 0 &&
      i.claimedBy === undefined &&
      openBlockers(i).length === 0
  );
  if (ready.length === 0) return [];
  const oldestDays = Math.max(...ready.map((i) => daysSince(i.createdAt, now)));
  // Idle by the shared health rule: a silent (stale) or offline agent cannot take work.
  const idle = snapshot.platform.registryError
    ? []
    : classifySnapshotFleet(snapshot, policy.stale, now).agents.filter(
        (a) => a.health.state === "idle"
      );
  const idleAgents = idle.length;
  if (idleAgents === 0 && oldestDays < t.unownedReadyMaxAgeDays) return [];

  // With idle agents, assigning is the fix (preview, then do it). Without any, assigning can
  // match nothing: the fix is a worker to take the work.
  const next =
    idleAgents > 0
      ? [
          toolCall(
            "agent_manage",
            { action: "smart_assign", projectId: snapshot.meta.projectId, dryRun: true },
            "write",
            "Preview which idle agents would take which ready items (dry run)"
          ),
          toolCall(
            "agent_manage",
            { action: "smart_assign", projectId: snapshot.meta.projectId },
            "write",
            "Hand the ready items to the idle agents"
          ),
        ]
      : [
          toolCall(
            "agent_work",
            { action: "register", name: "worker", role: "engineer" },
            "write",
            "No agent is idle: register a worker, then it can check out the ready items"
          ),
        ];
  return [
    buildInsight(
      {
        type: "unowned_ready_work",
        subject: projectSubject(snapshot),
        impact: 0.3 + 0.7 * ratio(ready.length, 10),
        urgency: idleAgents > 0 ? 0.7 : 0.5,
        confidence: 0.8 * itemsCompleteness(snapshot),
        headline:
          idleAgents > 0
            ? `${ready.length} ready item${ready.length === 1 ? "" : "s"} unowned while ${idleAgents} agent${idleAgents === 1 ? " is" : "s are"} idle`
            : `${ready.length} ready item${ready.length === 1 ? "" : "s"} unowned, oldest ${Math.floor(oldestDays)}d`,
        evidence: [
          { metric: "unowned_ready_items", value: ready.length },
          {
            metric: "oldest_age_days",
            value: round(oldestDays, 1),
            threshold: t.unownedReadyMaxAgeDays,
          },
          { metric: "idle_agents", value: idleAgents },
        ],
        related: topBy(ready, (i) => daysSince(i.createdAt, now), 5).map(issueSubject),
        agentIds: idle.map((a) => a.agent.id),
        roles: ["orchestrator", "em", "pm"],
        next,
      },
      policy,
      now
    ),
  ];
};

/**
 * An open `prd` issue nobody has broken into tasks: no sub-issues, no issue whose body says
 * "Part of PRD #N" (how `materialize_tasks` stamps its tasks), no board item under it and no
 * `prd:<n>` label. Waiting this long means the PRD stalled between "approved" and "planned",
 * which is the head of the loop.
 */
export const detectPrdUnplanned: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const unplanned = (snapshot.prds ?? [])
    .filter((prd) => daysSince(prd.createdAt, now) > t.prdUnplannedDays)
    .filter(
      (prd) =>
        prd.subIssueCount === 0 &&
        prd.referencingIssueCount === 0 &&
        !snapshot.items.some(
          (i) =>
            i.parentNumber === prd.number ||
            i.labels.some((l) => l.toLowerCase() === `prd:${prd.number}`)
        )
    )
    .map((prd) => ({ prd, ageDays: daysSince(prd.createdAt, now) }));

  return topBy(unplanned, (u) => u.ageDays, t.maxInsightsPerType).map(({ prd, ageDays }) =>
    buildInsight(
      {
        type: "prd_unplanned",
        subject: { kind: "issue", ref: issueRef(prd.number), title: prd.title, url: prd.url },
        impact: 0.6,
        urgency: 0.4 + 0.6 * ratio(ageDays / t.prdUnplannedDays - 1, 3),
        confidence: 0.75,
        headline: `PRD #${prd.number} is ${Math.floor(ageDays)}d old with no tasks planned from it`,
        evidence: [
          { metric: "age_days", value: round(ageDays, 1), threshold: t.prdUnplannedDays },
          { metric: "linked_tasks", value: 0 },
        ],
        roles: ["pm"],
        next: [
          toolCall(
            "ai_generate",
            { action: "generate_tasks", prd: String(prd.number) },
            "read",
            "Spends AI tokens (writes nothing): break the PRD into a task plan, then create the issues with materialize_tasks"
          ),
          toolCall(
            "manage_issues",
            { action: "get", issueId: String(prd.number) },
            "read",
            "Re-read the PRD before planning (or close it if it was dropped)"
          ),
        ],
      },
      policy,
      now
    )
  );
};

/** Strongly connected components of size > 1 (or a self-loop) in the open-blocker graph. */
function findCycles(items: readonly SnapshotItem[]): number[][] {
  const graph = new Map<number, number[]>();
  for (const item of items) {
    if (!isOpen(item)) continue;
    graph.set(item.number, openBlockers(item));
  }
  let counter = 0;
  const index = new Map<number, number>();
  const low = new Map<number, number>();
  const onStack = new Set<number>();
  const stack: number[] = [];
  const cycles: number[][] = [];

  const visit = (v: number): void => {
    index.set(v, counter);
    low.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!graph.has(w)) continue;
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v) ?? 0, low.get(w) ?? 0));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v) ?? 0, index.get(w) ?? 0));
      }
    }
    if (low.get(v) === index.get(v)) {
      const component: number[] = [];
      for (;;) {
        const w = stack.pop();
        if (w === undefined) break;
        onStack.delete(w);
        component.push(w);
        if (w === v) break;
      }
      const selfLoop = component.length === 1 && (graph.get(v) ?? []).includes(v);
      if (component.length > 1 || selfLoop) cycles.push(component.sort((a, b) => a - b));
    }
  };
  for (const v of graph.keys()) if (!index.has(v)) visit(v);
  return cycles;
}

/** Issues that (transitively) block each other: none of them can ever start. */
export const detectDependencyCycle: Detector = (snapshot, policy, now) => {
  const byNumber = new Map(snapshot.items.map((i) => [i.number, i]));
  return findCycles(snapshot.items).map((members) => {
    const [first = 0] = members;
    const firstItem = byNumber.get(first);
    const firstBlockers = firstItem ? openBlockers(firstItem) : [];
    const edgeTarget = firstBlockers.find((b) => members.includes(b)) ?? first;
    return buildInsight(
      {
        type: "dependency_cycle",
        subject: firstItem ? issueSubject(firstItem) : { kind: "issue", ref: issueRef(first) },
        impact: 0.8,
        urgency: 0.7,
        confidence: 1,
        headline: `Dependency cycle: ${members.map(issueRef).join(" → ")} → ${issueRef(first)}`,
        evidence: [
          { metric: "cycle_length", value: members.length },
          { metric: "members", value: members.map(issueRef).join(",") },
        ],
        related: members
          .filter((m) => m !== first)
          .flatMap((m) => {
            const item = byNumber.get(m);
            return item ? [issueSubject(item)] : [];
          }),
        roles: ["pm", "em", "orchestrator"],
        next: [
          toolCall(
            "manage_issues",
            {
              action: "list_dependencies",
              issueId: String(first),
              dependencyDirection: "blocked_by",
            },
            "read",
            "Inspect the blocking edges inside the cycle"
          ),
          toolCall(
            "manage_issues",
            {
              action: "remove_blocker",
              issueId: String(first),
              blockingIssueId: String(edgeTarget),
            },
            "destructive",
            `Break the cycle by removing ${issueRef(first)} blocked-by ${issueRef(edgeTarget)} (pick the weakest edge)`
          ),
        ],
      },
      policy,
      now
    );
  });
};
