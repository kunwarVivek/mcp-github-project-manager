import { projectExhaustionAt } from "../../../domain/briefs/fleet";
import { classifySnapshotFleet, snapshotLastSeen } from "../../../domain/insights/fleet-health";
import { urgencyFromHoursToBreach } from "../../../domain/insights/scoring";
import {
  type ProjectSnapshot,
  reviewWaitingSince,
  type SnapshotAgent,
  type SnapshotItem,
  type SnapshotMilestone,
} from "../../../domain/insights/snapshot";
import type { Insight, InsightDecision, InsightSubject } from "../../../domain/insights/types";
import { milestoneForecast } from "./delivery-risk";
import { blockedByEdges, milestoneBlockedRoots } from "./flow-blockers";
import type { Detector, InsightPolicy } from "./policy";
import {
  buildInsight,
  clamp01,
  dateOnly,
  isAwaitingReview,
  isOpen,
  issueSubject,
  itemsCompleteness,
  MS_PER_DAY,
  MS_PER_HOUR,
  MS_PER_MINUTE,
  pointsOrUndefined,
  ratio,
  reviewerAgentId,
  round,
  taskIssueNumber,
  toolCall,
  topBy,
} from "./support";

/*
 * Preventive twins of the reactive detectors: each fires while the condition can still be
 * averted and hands over to its reactive twin once the line is crossed (the two never fire
 * for the same state), so a reader is warned before the reclaim, the SLA miss, the empty budget.
 */

interface StaleSoon {
  agent: SnapshotAgent;
  silentMinutes: number;
  limitMinutes: number;
  breachAtMs: number;
}

/**
 * Agents holding a claim that have been silent for at least `agentStaleSoonFraction` of their
 * role's stale limit but not past it (past it, `agent_stale` owns the finding).
 */
function agentsStaleSoon(snapshot: ProjectSnapshot, policy: InsightPolicy, now: Date): StaleSoon[] {
  if (snapshot.platform.registryError) return [];
  const out: StaleSoon[] = [];
  for (const { agent, health } of classifySnapshotFleet(snapshot, policy.stale, now).agents) {
    // A task awaiting review sits with the reviewer by design; external workers have no heartbeat.
    if (!health.holdsClaim || agent.external === true || agent.status === "needs_review") continue;
    if (health.state !== "working" && health.state !== "blocked") continue;
    if (health.silentMinutes === undefined) continue;
    if (
      health.silentMinutes <
      health.staleLimitMinutes * policy.thresholds.agentStaleSoonFraction
    ) {
      continue;
    }
    const lastSeen = snapshotLastSeen(agent, snapshot);
    if (lastSeen === undefined) continue;
    out.push({
      agent,
      silentMinutes: health.silentMinutes,
      limitMinutes: health.staleLimitMinutes,
      breachAtMs: Date.parse(lastSeen) + health.staleLimitMinutes * MS_PER_MINUTE,
    });
  }
  return out;
}

/**
 * Epoch ms at which an agent's budget runs out at its average spend rate since the window began
 * (`now` when already spent). Undefined with no hard stop, no spend, or no usable window start.
 */
function budgetRunOutMs(
  snapshot: ProjectSnapshot,
  agent: SnapshotAgent,
  now: Date
): number | undefined {
  const budget = agent.budget;
  if (budget === undefined || budget.total <= 0 || budget.hardStop === false) return undefined;
  if (budget.used >= budget.total) return now.getTime();
  const owner = snapshot.agents.find((a) => a.id === (budget.ownerId ?? agent.id)) ?? agent;
  const eta = projectExhaustionAt({
    usedTokens: budget.used,
    totalTokens: budget.total,
    since: budget.lastResetAt ?? owner.registeredAt,
    now,
  });
  return eta === undefined ? undefined : Date.parse(eta);
}

/** A claim holder is about to be reclaimed as stale: it can still save its claim by heartbeating. */
export const detectAgentStaleSoon: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  return topBy(
    agentsStaleSoon(snapshot, policy, now),
    (s) => s.silentMinutes / s.limitMinutes,
    t.maxInsightsPerType
  ).map((soon) => {
    const { agent } = soon;
    const task = taskIssueNumber(agent.currentTaskId);
    const remaining = Math.max(0, Math.ceil((soon.breachAtMs - now.getTime()) / MS_PER_MINUTE));
    return buildInsight(
      {
        type: "agent_stale_soon",
        subject: { kind: "agent", ref: agent.id, title: agent.name },
        impact: 0.5,
        urgency: urgencyFromHoursToBreach(remaining / 60),
        confidence: 0.85,
        headline: `Agent ${agent.name} silent ${soon.silentMinutes}m${task ? ` on #${task}` : ""}; reclaimed in ~${remaining}m without a heartbeat`,
        evidence: [
          {
            metric: "silent_minutes",
            value: soon.silentMinutes,
            threshold: Math.floor(soon.limitMinutes * t.agentStaleSoonFraction),
          },
          { metric: "stale_limit_minutes", value: soon.limitMinutes },
          { metric: "minutes_to_stale", value: remaining },
        ],
        forecast: { breachAt: new Date(soon.breachAtMs).toISOString(), confidence: "high" },
        agentIds: [agent.id],
        roles: ["worker", "em", "orchestrator"],
        next: [
          toolCall(
            "agent_work",
            { action: "get_my_state", agentId: agent.id, staleAfterMinutes: soon.limitMinutes },
            "read",
            "The agent checks its own state and sends a heartbeat on its held task before it is reclaimed"
          ),
        ],
      },
      policy,
      now
    );
  });
};

/**
 * A claimed task whose holder is about to go silent past the stale limit, or whose budget is
 * projected to run out within the horizon: the work will stop before it finishes unless someone acts.
 */
export const detectClaimAtRisk: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const horizonMs = t.claimAtRiskHorizonHours * MS_PER_HOUR;
  const staleSoon = new Map(agentsStaleSoon(snapshot, policy, now).map((s) => [s.agent.id, s]));
  const agentsById = new Map(snapshot.agents.map((a) => [a.id, a]));

  const found: Array<{
    item: SnapshotItem;
    agent: SnapshotAgent;
    soon?: StaleSoon;
    runOutMs?: number;
  }> = [];
  for (const item of snapshot.items) {
    if (!isOpen(item) || item.claimedBy === undefined || isAwaitingReview(item)) continue;
    const agent = agentsById.get(item.claimedBy);
    if (agent === undefined) continue;
    const soonRaw = staleSoon.get(agent.id);
    const soon =
      soonRaw !== undefined && taskIssueNumber(agent.currentTaskId) === item.number
        ? soonRaw
        : undefined;
    const runOut = budgetRunOutMs(snapshot, agent, now);
    // An already-spent budget is `budget_exhausted`'s finding, not a forecast.
    const runOutMs =
      runOut !== undefined && runOut > now.getTime() && runOut - now.getTime() <= horizonMs
        ? runOut
        : undefined;
    if (soon === undefined && runOutMs === undefined) continue;
    found.push({
      item,
      agent,
      ...(soon ? { soon } : {}),
      ...(runOutMs === undefined ? {} : { runOutMs }),
    });
  }

  const breachOf = (f: (typeof found)[number]): number =>
    Math.min(
      f.soon?.breachAtMs ?? Number.POSITIVE_INFINITY,
      f.runOutMs ?? Number.POSITIVE_INFINITY
    );
  return topBy(found, (f) => -breachOf(f), t.maxInsightsPerType).map((f) => {
    const breachMs = breachOf(f);
    const hours = Math.max(0, (breachMs - now.getTime()) / MS_PER_HOUR);
    const reasons: string[] = [];
    if (f.soon) reasons.push("is about to go stale");
    if (f.runOutMs !== undefined) reasons.push("runs out of budget");
    return buildInsight(
      {
        type: "claim_at_risk",
        subject: issueSubject(f.item),
        impact: f.soon && f.runOutMs !== undefined ? 0.7 : 0.6,
        urgency: urgencyFromHoursToBreach(hours),
        confidence: (f.soon ? 0.85 : 0.6) * itemsCompleteness(snapshot),
        headline: `#${f.item.number} at risk: ${f.agent.name} ${reasons.join(" and ")} in ~${Math.max(1, Math.round(hours * 60))}m`,
        evidence: [
          ...(f.soon
            ? [
                {
                  metric: "holder_silent_minutes",
                  value: f.soon.silentMinutes,
                  threshold: Math.floor(f.soon.limitMinutes * t.agentStaleSoonFraction),
                },
              ]
            : []),
          ...(f.runOutMs === undefined
            ? []
            : [
                {
                  metric: "budget_runs_out_in_hours",
                  value: round((f.runOutMs - now.getTime()) / MS_PER_HOUR, 1),
                  threshold: t.claimAtRiskHorizonHours,
                },
              ]),
        ],
        forecast: {
          breachAt: new Date(breachMs).toISOString(),
          confidence: f.soon ? "high" : "low",
        },
        agentIds: [f.agent.id],
        roles: ["orchestrator", "em"],
        next: [
          toolCall(
            "agent_manage",
            { action: "get_budget", agentId: f.agent.id },
            "read",
            "Check the holder's remaining budget and health"
          ),
          toolCall(
            "agent_work",
            {
              action: "release_task",
              agentId: f.agent.id,
              taskId: String(f.item.number),
              reason: "Holder is about to stall or run out of budget; handing the claim back",
            },
            "write",
            "Release the claim now so another agent can take it before the holder stalls"
          ),
        ],
      },
      policy,
      now
    );
  });
};

/**
 * Work awaiting review will miss the review SLA soon: at least `reviewSlaForecastFraction` of it
 * has elapsed and it is not yet over (over, `review_queue_aging` owns the finding).
 */
export const detectReviewSlaForecast: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const slaMs = t.reviewQueueHours * MS_PER_HOUR;
  const nearing = snapshot.items
    .filter(isAwaitingReview)
    .map((item) => {
      const since = Date.parse(reviewWaitingSince(item));
      return { item, waitedMs: now.getTime() - since, breachMs: since + slaMs };
    })
    .filter((w) => w.waitedMs >= slaMs * t.reviewSlaForecastFraction && w.waitedMs <= slaMs);
  if (nearing.length === 0) return [];

  const soonest = Math.min(...nearing.map((w) => w.breachMs));
  const hoursLeft = Math.max(0, (soonest - now.getTime()) / MS_PER_HOUR);
  const oldestHours = Math.max(...nearing.map((w) => w.waitedMs)) / MS_PER_HOUR;
  const reviewer = reviewerAgentId(snapshot);
  return [
    buildInsight(
      {
        type: "review_sla_forecast",
        subject: { kind: "project", ref: snapshot.meta.projectId, title: snapshot.meta.title },
        impact: 0.4 + 0.4 * ratio(nearing.length, 5),
        urgency: urgencyFromHoursToBreach(hoursLeft),
        confidence: 0.8 * itemsCompleteness(snapshot),
        headline: `${nearing.length} review${nearing.length === 1 ? "" : "s"} will miss the ${t.reviewQueueHours}h SLA within ${Math.max(1, Math.ceil(hoursLeft))}h`,
        evidence: [
          { metric: "reviews_nearing_sla", value: nearing.length },
          {
            metric: "oldest_wait_hours",
            value: round(oldestHours, 1),
            threshold: round(t.reviewQueueHours * t.reviewSlaForecastFraction, 1),
          },
          { metric: "hours_to_breach", value: round(hoursLeft, 1), threshold: t.reviewQueueHours },
        ],
        forecast: { breachAt: new Date(soonest).toISOString(), confidence: "high" },
        related: topBy(nearing, (w) => w.waitedMs, 5).map((w) => issueSubject(w.item)),
        roles: ["reviewer", "em", "orchestrator"],
        next: [
          reviewer === undefined
            ? toolCall(
                "agent_work",
                { action: "register", name: "reviewer", role: "reviewer" },
                "write",
                "No reviewer agent is registered: register one to staff the queue before the SLA is missed"
              )
            : toolCall(
                "agent_work",
                {
                  action: "checkout_task",
                  agentId: reviewer,
                  projectId: snapshot.meta.projectId,
                  reviewQueue: true,
                },
                "write",
                `Have ${reviewer} take the oldest submitted task from the review queue`
              ),
          toolCall(
            "manage_prs",
            { action: "list", state: "open" },
            "read",
            "List the open pull requests behind the queue"
          ),
        ],
      },
      policy,
      now
    ),
  ];
};

type MilestoneWithDue = SnapshotMilestone & { dueOn: string };

/** Open milestones with a due date and open work: the ones a release can still miss. */
function openDatedMilestones(snapshot: ProjectSnapshot): MilestoneWithDue[] {
  return snapshot.milestones.flatMap((m) =>
    m.state === "open" && m.dueOn !== undefined && m.openIssues > 0
      ? [{ ...m, dueOn: m.dueOn }]
      : []
  );
}

/** Agents holding open items of the milestone whose budget runs out before `untilMs`. */
function budgetRisksBefore(
  snapshot: ProjectSnapshot,
  milestoneNumber: number,
  untilMs: number,
  now: Date
): { agentIds: string[]; firstMs?: number } {
  const holders = new Set(
    snapshot.items.flatMap((i) =>
      isOpen(i) && i.milestoneNumber === milestoneNumber && i.claimedBy !== undefined
        ? [i.claimedBy]
        : []
    )
  );
  const agentIds: string[] = [];
  let firstMs: number | undefined;
  for (const agent of snapshot.agents) {
    if (!holders.has(agent.id)) continue;
    const runOut = budgetRunOutMs(snapshot, agent, now);
    if (runOut === undefined || runOut >= untilMs) continue;
    agentIds.push(agent.id);
    firstMs = firstMs === undefined ? runOut : Math.min(firstMs, runOut);
  }
  return { agentIds, ...(firstMs === undefined ? {} : { firstMs }) };
}

/**
 * Exec roll-up: a milestone that several independent risks threaten at once (the schedule
 * forecast slips, a blocked chain holds a share of its scope, an agent's budget ends before the
 * due date). It needs at least two, so it fires before throughput alone proves the slip
 * (`milestone_at_risk`), and it carries the decision the exec has to make.
 */
export const detectReleaseUnlikely: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const edges = blockedByEdges(snapshot);
  const out: Insight[] = [];

  for (const milestone of openDatedMilestones(snapshot)) {
    const dueMs = Date.parse(milestone.dueOn);
    const { health } = milestoneForecast(snapshot, policy, milestone, now);
    const slipping = health.verdict === "at_risk" || health.verdict === "off_track";

    const roots = milestoneBlockedRoots(snapshot, edges, milestone.number);
    const blockedItems = [...roots.values()].reduce((n, items) => n + items.length, 0);
    const openInMilestone = snapshot.items.filter(
      (i) => isOpen(i) && i.milestoneNumber === milestone.number
    ).length;
    const blocked =
      blockedItems > 0 && blockedItems / Math.max(1, openInMilestone) >= t.releaseBlockedShare;

    const budget = budgetRisksBefore(snapshot, milestone.number, dueMs, now);
    const broke = budget.agentIds.length > 0;

    const factors = [slipping, blocked, broke].filter(Boolean).length;
    if (factors < 2) continue;

    const hoursToDue = (dueMs - now.getTime()) / MS_PER_HOUR;
    const slipDays = health.slipDays ?? health.daysOverdue ?? 0;
    const factorNames = [
      ...(slipping ? ["the forecast slips"] : []),
      ...(blocked ? ["blocked chains hold its scope"] : []),
      ...(broke ? ["a budget ends before the due date"] : []),
    ];
    // The slip is certain once half the remaining time is gone, or when the first budget ends.
    const decideByMs = Math.min(
      budget.firstMs ?? Number.POSITIVE_INFINITY,
      Math.max(now.getTime(), now.getTime() + (dueMs - now.getTime()) * t.releaseDecideByFraction)
    );
    const rootRefs = [...roots.keys()].slice(0, 3);
    const budgetAgent = budget.agentIds[0];
    const milestoneId = String(milestone.number);

    const decision: InsightDecision = {
      question: `Cut scope, move the date, or add capacity for ${milestone.title}?`,
      options: [
        {
          label: "Cut scope",
          consequence: `Defer open items to a later milestone so the rest lands by ${dateOnly(milestone.dueOn)}; the deferred items slip.`,
          next: toolCall(
            "manage_milestones",
            { action: "get_metrics", milestoneId, includeIssues: true },
            "read",
            "List the open issues to choose what to defer"
          ),
        },
        {
          label: "Move the date",
          consequence:
            health.projectedFinish === undefined
              ? `Re-baseline ${milestone.title}; no finish can be projected yet (nothing closed lately), so pick a date from the readiness check.`
              : `Re-baseline ${milestone.title} to ${dateOnly(health.projectedFinish)}; everything that depends on the release moves with it.`,
          ...(health.projectedFinish === undefined
            ? {}
            : {
                next: toolCall(
                  "manage_milestones",
                  { action: "update", milestoneId, dueDate: health.projectedFinish },
                  "write",
                  "Re-baseline the due date to the projected finish"
                ),
              }),
        },
        {
          label: "Add capacity",
          consequence: broke
            ? `Raise the budget of ${budgetAgent} so its claimed work can finish; blocked items still wait for their root blocker.`
            : "Register another worker for the unblocked items; blocked items still wait for their root blocker.",
        },
      ],
      decideBy: new Date(decideByMs).toISOString(),
      owner: { role: "exec" },
    };

    const next = [
      toolCall(
        "analytics",
        {
          action: "release_readiness",
          projectId: snapshot.meta.projectId,
          milestone: milestone.number,
        },
        "read",
        "See open issues, PRs and what still blocks the release"
      ),
    ];
    if (blocked && rootRefs[0] !== undefined) {
      next.push(
        toolCall(
          "analytics",
          { action: "critical_path", projectId: snapshot.meta.projectId },
          "read",
          `Trace the chain behind the root blocker ${rootRefs[0]}: it cannot start until that is done`
        )
      );
    }
    if (broke && budgetAgent !== undefined) {
      next.push(
        toolCall(
          "analytics",
          { action: "exec_summary", projectId: snapshot.meta.projectId },
          "read",
          `See the fleet spend: the budget of ${budgetAgent} ends before the due date`
        )
      );
    }

    const related: InsightSubject[] = rootRefs.map((ref) => ({ kind: "issue", ref }));
    out.push(
      buildInsight(
        {
          type: "release_unlikely",
          subject: { kind: "milestone", ref: milestoneId, title: milestone.title },
          impact: 0.6 + 0.4 * ratio(milestone.openIssues, t.milestoneFullImpactItems),
          urgency: Math.max(urgencyFromHoursToBreach(hoursToDue), 0.4 + 0.15 * factors),
          confidence: 0.75 * itemsCompleteness(snapshot),
          headline: `${milestone.title} is unlikely to ship by ${dateOnly(milestone.dueOn)}: ${factorNames.join(", ")}`,
          evidence: [
            ...(slipping ? [{ metric: "slip_days", value: slipDays, threshold: 0 }] : []),
            ...(blocked
              ? [
                  {
                    metric: "blocked_open_items",
                    value: blockedItems,
                    threshold: Math.ceil(openInMilestone * t.releaseBlockedShare),
                  },
                ]
              : []),
            ...(broke
              ? [{ metric: "budget_agents_ending_before_due", value: budget.agentIds.length }]
              : []),
          ],
          forecast: {
            breachAt: milestone.dueOn,
            confidence: factors >= 3 ? "high" : "medium",
          },
          related,
          agentIds: budget.agentIds,
          roles: ["exec", "pm"],
          next,
          decision,
        },
        policy,
        now
      )
    );
  }
  return out;
};

/**
 * Items created into a running sprint after it started, as a share of its scope: the scope the
 * sprint committed to is no longer the scope it carries. (Milestones carry no start date in the
 * snapshot, so only sprints can be measured.)
 */
export const detectScopeCreep: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const out: Insight[] = [];
  for (const iteration of snapshot.iterations) {
    if (iteration.done) continue;
    const start = Date.parse(iteration.startDate);
    const end = start + iteration.durationDays * MS_PER_DAY;
    if (Number.isNaN(start) || now.getTime() < start || now.getTime() >= end) continue;

    const inSprint = snapshot.items.filter((i) => i.sprint?.iterationId === iteration.id);
    const allPointed =
      inSprint.length > 0 && inSprint.every((i) => pointsOrUndefined(i) !== undefined);
    const weight = (i: SnapshotItem): number => (allPointed ? (pointsOrUndefined(i) ?? 0) : 1);
    const added = inSprint.filter((i) => Date.parse(i.createdAt) > start);
    const scope = inSprint.reduce((sum, i) => sum + weight(i), 0);
    const addedScope = added.reduce((sum, i) => sum + weight(i), 0);
    if (scope <= 0 || added.length < t.scopeCreepMinAdded) continue;
    const share = addedScope / scope;
    if (share < t.scopeCreepFraction) continue;

    const unit = allPointed ? "points" : "items";
    const hoursLeft = (end - now.getTime()) / MS_PER_HOUR;
    const sprintId = iteration.id;
    const addedNumbers = topBy(added, (i) => Date.parse(i.createdAt), 20).map((i) =>
      String(i.number)
    );
    const decision: InsightDecision = {
      question: `Absorb, cut or extend: ${iteration.title} grew ${Math.round(share * 100)}% after it started?`,
      options: [
        {
          label: "Cut the added scope",
          consequence: `Take the ${added.length} added ${added.length === 1 ? "item" : "items"} back out of the sprint; they wait for the next one.`,
          next: toolCall(
            "manage_sprints",
            {
              action: "remove_issues",
              projectId: snapshot.meta.projectId,
              sprintId,
              issueIds: addedNumbers,
            },
            "write",
            "Remove the items created after the sprint started"
          ),
        },
        {
          label: "Extend the sprint",
          consequence:
            "Keep everything and move the end date; later sprints shift by the same amount.",
        },
        {
          label: "Absorb the growth",
          consequence: `Keep scope and dates: ~${round(addedScope, 1)} ${unit} more than planned will likely spill at the end.`,
        },
      ],
      decideBy: new Date(
        Math.max(now.getTime(), now.getTime() + (end - now.getTime()) / 2)
      ).toISOString(),
      owner: { role: "pm" },
    };
    out.push(
      buildInsight(
        {
          type: "scope_creep",
          subject: { kind: "sprint", ref: sprintId, title: iteration.title },
          impact: 0.4 + 0.5 * clamp01(share),
          urgency: Math.max(0.4, urgencyFromHoursToBreach(hoursLeft)),
          confidence: 0.7 * itemsCompleteness(snapshot),
          headline: `Sprint ${iteration.title} grew ${Math.round(share * 100)}% since it started (${added.length} ${added.length === 1 ? "item" : "items"} added)`,
          evidence: [
            { metric: "added_share", value: round(share), threshold: t.scopeCreepFraction },
            { metric: "added_since_start", value: round(addedScope, 1), window: unit },
            { metric: "scope_now", value: round(scope, 1), window: unit },
          ],
          forecast: { breachAt: new Date(end).toISOString(), confidence: "low" },
          related: added.slice(0, 5).map(issueSubject),
          roles: ["pm", "exec"],
          next: [
            toolCall(
              "analytics",
              { action: "sprint_burndown", projectId: snapshot.meta.projectId, sprintId },
              "read",
              "See the burndown and where scope was added"
            ),
            toolCall(
              "manage_sprints",
              { action: "get_metrics", projectId: snapshot.meta.projectId, sprintId },
              "read",
              "Check sprint metrics before deciding what to cut"
            ),
          ],
          decision,
        },
        policy,
        now
      )
    );
  }
  return out;
};

/** Who holds an item: the claiming agent, else its first assignee. */
function holderOf(item: SnapshotItem): string | undefined {
  return item.claimedBy ?? item.assignees[0];
}

/**
 * One holder carries most of a milestone's open work, or alone holds the root of its blocked
 * chain: if they stall, the milestone stalls with them.
 */
export const detectSinglePointOfFailure: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const edges = blockedByEdges(snapshot);
  const byNumber = new Map(snapshot.items.map((i) => [i.number, i]));
  const fleet = snapshot.platform.registryError
    ? []
    : classifySnapshotFleet(snapshot, policy.stale, now).agents;
  const out: Insight[] = [];

  for (const milestone of snapshot.milestones) {
    if (milestone.state !== "open") continue;
    const open = snapshot.items.filter((i) => isOpen(i) && i.milestoneNumber === milestone.number);
    if (open.length < t.singlePointMinOpenItems) continue;

    const counts = new Map<string, number>();
    for (const item of open) {
      const holder = holderOf(item);
      if (holder !== undefined) counts.set(holder, (counts.get(holder) ?? 0) + 1);
    }
    const [lead] = topBy([...counts.entries()], ([, n]) => n, 1);
    let holder: string | undefined;
    let headline = "";
    let evidence: Insight["evidence"] = [];
    let share = 0;
    if (lead !== undefined && lead[1] / open.length > t.singlePointShare) {
      holder = lead[0];
      share = lead[1] / open.length;
      headline = `${holder} holds ${lead[1]} of ${open.length} open items in ${milestone.title} (${Math.round(share * 100)}%)`;
      evidence = [
        { metric: "holder_share", value: round(share), threshold: t.singlePointShare },
        { metric: "open_items", value: open.length, threshold: t.singlePointMinOpenItems },
      ];
    } else {
      for (const [root, blockedNumbers] of milestoneBlockedRoots(
        snapshot,
        edges,
        milestone.number
      )) {
        const rootItem = byNumber.get(Number(root.slice(1)));
        const rootHolder = rootItem === undefined ? undefined : holderOf(rootItem);
        const members = [Number(root.slice(1)), ...blockedNumbers];
        const holders = new Set(
          members.flatMap((n) => {
            const h =
              byNumber.get(n) === undefined ? undefined : holderOf(byNumber.get(n) as SnapshotItem);
            return h === undefined ? [] : [h];
          })
        );
        if (
          rootHolder !== undefined &&
          holders.size === 1 &&
          members.length >= t.singlePointChainItems
        ) {
          holder = rootHolder;
          share = open.length === 0 ? 0 : blockedNumbers.length / open.length;
          headline = `${holder} alone holds ${root}, the root of a ${members.length}-item blocked chain in ${milestone.title}`;
          evidence = [
            {
              metric: "sole_holder_chain_items",
              value: members.length,
              threshold: t.singlePointChainItems,
            },
            { metric: "open_items", value: open.length },
          ];
          break;
        }
      }
    }
    if (holder === undefined) continue;

    const isAgent = snapshot.agents.some((a) => a.id === holder);
    const idleOthers = fleet.filter((a) => a.health.state === "idle" && a.agent.id !== holder);
    const milestoneId = String(milestone.number);
    const hoursToDue =
      milestone.dueOn === undefined
        ? undefined
        : (Date.parse(milestone.dueOn) - now.getTime()) / MS_PER_HOUR;
    const next = [
      toolCall(
        "manage_milestones",
        { action: "get_metrics", milestoneId, includeIssues: true },
        "read",
        "See which open issues the holder carries"
      ),
    ];
    if (isAgent && idleOthers.length > 0) {
      next.push(
        toolCall(
          "agent_manage",
          {
            action: "smart_assign",
            projectId: snapshot.meta.projectId,
            agentIds: idleOthers.map((a) => a.agent.id),
            dryRun: true,
          },
          "write",
          "Preview handing unclaimed work to the other idle agents (dry run)"
        ),
        toolCall(
          "agent_manage",
          {
            action: "smart_assign",
            projectId: snapshot.meta.projectId,
            agentIds: idleOthers.map((a) => a.agent.id),
          },
          "write",
          "Spread unclaimed work over the other idle agents"
        )
      );
    } else if (!isAgent) {
      next.push(
        toolCall(
          "manage_issues",
          { action: "list", assignee: holder, milestone: milestoneId },
          "read",
          "Review what this person holds before reassigning"
        )
      );
    }

    out.push(
      buildInsight(
        {
          type: "single_point_of_failure",
          subject: { kind: "milestone", ref: milestoneId, title: milestone.title },
          impact: 0.5 + 0.5 * clamp01(share),
          urgency: Math.max(0.4, urgencyFromHoursToBreach(hoursToDue)),
          confidence: 0.7 * itemsCompleteness(snapshot),
          headline,
          evidence,
          ...(isAgent ? { agentIds: [holder] } : {}),
          related: isAgent ? [{ kind: "agent", ref: holder }] : [],
          roles: ["em", "pm"],
          next,
        },
        policy,
        now
      )
    );
  }
  return out;
};
