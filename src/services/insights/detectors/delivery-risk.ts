import { assessMilestoneHealth, assessSprintHealth } from "../../../domain/briefs/health";
import { urgencyFromAge, urgencyFromHoursToBreach } from "../../../domain/insights/scoring";
import type {
  ProjectSnapshot,
  SnapshotItem,
  SnapshotMilestone,
} from "../../../domain/insights/snapshot";
import type { Insight } from "../../../domain/insights/types";
import { blockedByEdges, dominantBlockedRoot, milestoneBlockedRoots } from "./flow-blockers";
import type { Detector, InsightPolicy } from "./policy";
import {
  buildInsight,
  clamp01,
  dateOnly,
  daysSince,
  isInProgress,
  isOpen,
  issueSubject,
  itemsCompleteness,
  MS_PER_DAY,
  MS_PER_HOUR,
  openBlockers,
  pointsOrUndefined,
  projectSubject,
  ratio,
  round,
  toolCall,
  topBy,
} from "./support";

/** Slip (days) at which projection-driven urgency saturates; also stands in for "never finishes". */
const SATURATED_SLIP_DAYS = 14;

/** Confidence factor of a milestone with no recent activity and no projection (below any live slip). */
const DORMANT_CONFIDENCE_FACTOR = 0.15;

/**
 * The schedule verdict of an open milestone with a due date, from its recent closes: the one
 * measurement `milestone_at_risk` and the `release_unlikely` roll-up share.
 */
export function milestoneForecast(
  snapshot: ProjectSnapshot,
  policy: InsightPolicy,
  milestone: SnapshotMilestone & { dueOn: string },
  now: Date
) {
  const t = policy.thresholds;
  const windowMs = t.milestoneThroughputWindowDays * MS_PER_DAY;
  const closedInWindow = snapshot.items.filter((item) => {
    if (item.milestoneNumber !== milestone.number || item.closedAt === undefined) return false;
    const age = now.getTime() - Date.parse(item.closedAt);
    return age >= 0 && age <= windowMs;
  }).length;
  const rate = closedInWindow / t.milestoneThroughputWindowDays;
  const health = assessMilestoneHealth({
    milestone: { number: milestone.number, title: milestone.title, dueOn: milestone.dueOn },
    open: milestone.openIssues,
    closed: milestone.closedIssues,
    throughputPerDay: rate,
    now,
    atRiskSlipDays: t.milestoneAtRiskSlipDays,
  });
  return { health, rate, closedInWindow };
}

/** A milestone that is slipping or overdue. Breach date is projected from recent closes. */
export const detectMilestoneAtRisk: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const edges = blockedByEdges(snapshot);
  const out: Insight[] = [];

  for (const milestone of snapshot.milestones) {
    if (milestone.state !== "open" || milestone.dueOn === undefined || milestone.openIssues === 0) {
      continue;
    }
    const { health, rate, closedInWindow } = milestoneForecast(
      snapshot,
      policy,
      { ...milestone, dueOn: milestone.dueOn },
      now
    );
    if (health.verdict !== "at_risk" && health.verdict !== "off_track") continue;
    // The blocked chain holding the most of this milestone's open items: the cause `collapseByCause` folds into.
    const rootCause = dominantBlockedRoot(milestoneBlockedRoots(snapshot, edges, milestone.number));

    const hoursToDue = (Date.parse(milestone.dueOn) - now.getTime()) / MS_PER_HOUR;
    const thin = closedInWindow < 3;
    // Nothing closed lately and no projected slip: a dormant milestone, housekeeping rather than
    // a live schedule risk, so it ranks below one that is actually slipping.
    const dormant =
      closedInWindow === 0 && health.slipDays === undefined && health.daysOverdue === undefined;
    const confidence =
      (health.verdict === "off_track" ? 0.9 : 0.6) *
      (thin ? 0.7 : 1) *
      (dormant ? DORMANT_CONFIDENCE_FACTOR : 1) *
      itemsCompleteness(snapshot);

    let headline: string;
    if (health.daysOverdue !== undefined) {
      headline = `Milestone ${milestone.title} is ${health.daysOverdue}d overdue with ${milestone.openIssues} open`;
    } else if (health.slipDays !== undefined) {
      headline = `Milestone ${milestone.title} will miss ${dateOnly(milestone.dueOn)} by ~${health.slipDays}d`;
    } else {
      headline = `Milestone ${milestone.title}: ${milestone.openIssues} open, none closed in ${t.milestoneThroughputWindowDays}d`;
    }

    const next = [
      toolCall(
        "manage_milestones",
        { action: "get_metrics", milestoneId: String(milestone.number), includeIssues: true },
        "read",
        "Inspect which open issues keep the milestone from finishing"
      ),
    ];
    if (health.projectedFinish !== undefined) {
      next.push(
        toolCall(
          "manage_milestones",
          {
            action: "update",
            milestoneId: String(milestone.number),
            dueDate: health.projectedFinish,
          },
          "write",
          "Re-baseline the due date to the projected finish, or cut scope instead"
        )
      );
    }

    out.push(
      buildInsight(
        {
          type: "milestone_at_risk",
          subject: { kind: "milestone", ref: String(milestone.number), title: milestone.title },
          impact: Math.max(0.4, ratio(milestone.openIssues, t.milestoneFullImpactItems)),
          // A far-off due date is not calm when the projection misses it by a wide margin.
          urgency: Math.max(
            urgencyFromHoursToBreach(hoursToDue),
            0.3 +
              0.6 *
                ratio(
                  health.slipDays ?? (rate === 0 ? SATURATED_SLIP_DAYS : 0),
                  SATURATED_SLIP_DAYS
                )
          ),
          confidence,
          headline,
          evidence: [
            {
              metric: "slip_days",
              value: health.slipDays ?? health.daysOverdue ?? 0,
              threshold: 0,
            },
            { metric: "open_issues", value: milestone.openIssues },
            rootCause === undefined
              ? {
                  metric: "throughput_per_day",
                  value: round(rate),
                  window: `${t.milestoneThroughputWindowDays}d`,
                }
              : { metric: "root_cause", value: rootCause },
          ],
          ...(health.projectedFinish
            ? {
                forecast: {
                  breachAt: health.projectedFinish,
                  confidence: thin ? "low" : "medium",
                } as const,
              }
            : {}),
          roles: ["exec", "pm", "em"],
          next,
        },
        policy,
        now
      )
    );
  }
  return out;
};

/** The running sprint is behind its ideal burndown and will spill. */
export const detectSprintOffTrack: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const out: Insight[] = [];

  for (const iteration of snapshot.iterations) {
    if (iteration.done) continue;
    const start = Date.parse(iteration.startDate);
    const end = start + iteration.durationDays * MS_PER_DAY;
    if (Number.isNaN(start) || now.getTime() < start || now.getTime() >= end) continue;

    const inSprint = snapshot.items.filter((i) => i.sprint?.iterationId === iteration.id);
    if (inSprint.length === 0) continue;
    const allPointed = inSprint.every((i) => pointsOrUndefined(i) !== undefined);
    const unit = allPointed ? "points" : "items";
    const weight = (i: SnapshotItem): number => (allPointed ? (pointsOrUndefined(i) ?? 0) : 1);
    const scope = inSprint.reduce((sum, i) => sum + weight(i), 0);
    const completed = inSprint.filter((i) => !isOpen(i)).reduce((sum, i) => sum + weight(i), 0);

    const health = assessSprintHealth({
      sprint: {
        id: iteration.id,
        title: iteration.title,
        startsAt: new Date(start).toISOString(),
        endsAt: new Date(end).toISOString(),
      },
      unit,
      scope,
      completed,
      now,
      tolerance: { onTrack: t.sprintBehindOnTrack, atRisk: t.sprintBehindAtRisk },
    });
    if (health.verdict !== "at_risk" && health.verdict !== "off_track") continue;

    const elapsed = clamp01((now.getTime() - start) / (end - start));
    out.push(
      buildInsight(
        {
          type: "sprint_off_track",
          subject: { kind: "sprint", ref: iteration.id, title: iteration.title },
          impact: Math.max(0.3, ratio(health.projectedSpill, scope)),
          urgency: urgencyFromHoursToBreach((end - now.getTime()) / MS_PER_HOUR),
          confidence:
            (health.verdict === "off_track" ? 1 : 0.75) *
            (0.4 + 0.5 * elapsed) *
            itemsCompleteness(snapshot),
          headline: `Sprint ${iteration.title} is ${health.burndown.delta} ${unit} behind; ~${health.projectedSpill} will spill`,
          evidence: [
            {
              metric: "behind_ideal",
              value: health.burndown.delta,
              threshold: round(scope * t.sprintBehindOnTrack),
              window: unit,
            },
            { metric: "projected_spill", value: health.projectedSpill, window: unit },
            { metric: "days_left", value: health.daysLeft },
          ],
          forecast: {
            breachAt: new Date(end).toISOString(),
            confidence: elapsed < 0.25 ? "low" : elapsed < 0.6 ? "medium" : "high",
          },
          roles: ["pm", "em"],
          next: [
            toolCall(
              "analytics",
              {
                action: "sprint_burndown",
                projectId: snapshot.meta.projectId,
                sprintId: iteration.id,
              },
              "read",
              "See the burndown and which scope was added mid-sprint"
            ),
            toolCall(
              "manage_sprints",
              { action: "get_metrics", projectId: snapshot.meta.projectId, sprintId: iteration.id },
              "read",
              "Check sprint metrics before cutting scope"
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

/** Items closed per week fell sharply against the recent baseline. */
export const detectThroughputDrop: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const recentMs = t.throughputRecentDays * MS_PER_DAY;
  const baselineMs = t.throughputBaselineDays * MS_PER_DAY;

  let recent = 0;
  let baseline = 0;
  for (const item of snapshot.items) {
    if (item.closedAt === undefined) continue;
    const age = now.getTime() - Date.parse(item.closedAt);
    if (age < 0) continue;
    if (age <= recentMs) recent += 1;
    else if (age <= recentMs + baselineMs) baseline += 1;
  }
  const baselinePerWeek = (baseline / t.throughputBaselineDays) * 7;
  const recentPerWeek = (recent / t.throughputRecentDays) * 7;
  if (baselinePerWeek < t.throughputMinBaselinePerWeek) return [];
  const drop = 1 - recentPerWeek / baselinePerWeek;
  if (drop < t.throughputDropFraction) return [];

  return [
    buildInsight(
      {
        type: "throughput_drop",
        subject: projectSubject(snapshot),
        impact: clamp01(drop),
        urgency: urgencyFromAge(drop / t.throughputDropFraction - 1),
        confidence: Math.min(1, 0.4 + baselinePerWeek / 20) * itemsCompleteness(snapshot),
        headline: `Throughput fell ${Math.round(drop * 100)}%: ${round(recentPerWeek, 1)}/week now vs ${round(baselinePerWeek, 1)}/week before${snapshot.meta.truncation.items ? " (lower bound: item list capped)" : ""}`,
        evidence: [
          {
            metric: "closed_per_week_recent",
            value: round(recentPerWeek, 1),
            threshold: round(baselinePerWeek * (1 - t.throughputDropFraction), 1),
            window: `${t.throughputRecentDays}d`,
          },
          {
            metric: "closed_per_week_baseline",
            value: round(baselinePerWeek, 1),
            window: `${t.throughputBaselineDays}d${snapshot.meta.truncation.items ? ", lower bound (item list capped)" : ""}`,
          },
          { metric: "drop_fraction", value: round(drop), threshold: t.throughputDropFraction },
        ],
        roles: ["exec", "pm", "em"],
        next: [
          toolCall(
            "analytics",
            {
              action: "throughput",
              projectId: snapshot.meta.projectId,
              // Team policy may set fractional windows; the action takes whole days.
              sinceDays: Math.ceil(t.throughputRecentDays + t.throughputBaselineDays),
              bucket: "week",
            },
            "read",
            "See the weekly throughput trend"
          ),
          toolCall(
            "analytics",
            { action: "bottlenecks", projectId: snapshot.meta.projectId },
            "read",
            "See which stage holds work longest: stale agents, reviews or blocked items"
          ),
        ],
      },
      policy,
      now
    ),
  ];
};

function p90(sortedAscending: number[]): number {
  const idx = Math.max(0, Math.ceil(0.9 * sortedAscending.length) - 1);
  return sortedAscending[idx] ?? 0;
}

/** An in-progress item is far older than recent items took to close. */
export const detectCycleTimeOutlier: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const windowMs = t.cycleTimeWindowDays * MS_PER_DAY;
  const samples: number[] = [];
  for (const item of snapshot.items) {
    if (item.closedAt === undefined) continue;
    const sinceClose = now.getTime() - Date.parse(item.closedAt);
    if (sinceClose < 0 || sinceClose > windowMs) continue;
    samples.push(Date.parse(item.closedAt) - Date.parse(item.createdAt));
  }
  if (samples.length < t.cycleTimeMinSamples) return [];
  samples.sort((a, b) => a - b);
  const thresholdMs = Math.max(
    p90(samples) * t.cycleTimeP90Multiple,
    t.cycleTimeMinAgeDays * MS_PER_DAY
  );
  const thresholdDays = thresholdMs / MS_PER_DAY;

  const outliers = snapshot.items
    .filter((i) => isInProgress(i) && openBlockers(i).length === 0)
    .map((item) => ({ item, ageDays: daysSince(item.createdAt, now) }))
    .filter((o) => o.ageDays * MS_PER_DAY > thresholdMs);

  return topBy(outliers, (o) => o.ageDays, t.maxInsightsPerType).map(({ item, ageDays }) =>
    buildInsight(
      {
        type: "cycle_time_outlier",
        subject: issueSubject(item),
        impact: 0.4 + 0.6 * ratio(ageDays / thresholdDays - 1, 3),
        urgency: urgencyFromAge(ageDays / thresholdDays - 1),
        confidence: Math.min(0.9, 0.4 + samples.length / 40) * itemsCompleteness(snapshot),
        headline: `#${item.number} in progress ${Math.round(ageDays)}d, typical finish is under ${Math.round(thresholdDays)}d`,
        evidence: [
          {
            metric: "age_days",
            value: round(ageDays, 1),
            threshold: round(thresholdDays, 1),
          },
          {
            metric: "closed_samples",
            value: samples.length,
            window: `${t.cycleTimeWindowDays}d${snapshot.meta.truncation.items ? ", lower bound (item list capped)" : ""}`,
          },
        ],
        roles: ["em", "orchestrator"],
        next: [
          toolCall(
            "manage_issues",
            { action: "get", issueId: String(item.number) },
            "read",
            "Read the issue and its recent activity"
          ),
          toolCall(
            "agent_work",
            { action: "get_task_context", taskId: String(item.number) },
            "read",
            "Get the task context to unblock or split the work"
          ),
        ],
      },
      policy,
      now
    )
  );
};

/** The in-progress item an overloaded owner started last: the cheapest one to hand back. */
function excessItem(items: readonly SnapshotItem[]): SnapshotItem {
  return [...items].sort(
    (a, b) =>
      Date.parse(b.claimedAt ?? b.createdAt) - Date.parse(a.claimedAt ?? a.createdAt) ||
      b.number - a.number
  )[0] as SnapshotItem;
}

/** One owner carries more in-progress items than the WIP limit. */
export const detectWipOverload: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const byOwner = new Map<string, SnapshotItem[]>();
  for (const item of snapshot.items) {
    if (!isInProgress(item)) continue;
    const owners = item.claimedBy ? [item.claimedBy] : item.assignees;
    for (const owner of owners) {
      const list = byOwner.get(owner) ?? [];
      list.push(item);
      byOwner.set(owner, list);
    }
  }
  const knownAgents = new Set(snapshot.agents.map((a) => a.id));

  const overloaded = [...byOwner.entries()].filter(([, items]) => items.length > t.wipLimit);
  return topBy(overloaded, ([, items]) => items.length, t.maxInsightsPerType).map(
    ([owner, items]) => {
      // An agent owner is named by `claimedBy` (an agent id), which no assignee filter matches;
      // the work comes off it by releasing an excess claim, which returns the task to the pool.
      // A human owner is a GitHub login: the assignee list is the call that shows their load.
      const next = knownAgents.has(owner)
        ? [
            toolCall(
              "agent_work",
              { action: "get_my_state", agentId: owner },
              "read",
              `See what ${owner} holds and whether it is moving`
            ),
            toolCall(
              "agent_work",
              {
                action: "release_task",
                agentId: owner,
                taskId: String(excessItem(items).number),
                reason: `WIP over the limit of ${t.wipLimit}: returned to the pool for another agent`,
              },
              "write",
              `Return #${excessItem(items).number} (the most recently started) to the pool to get ${owner} under the limit`
            ),
          ]
        : [
            toolCall(
              "manage_issues",
              { action: "list", assignee: owner, status: "open" },
              "read",
              `List everything ${owner} has open`
            ),
          ];
      return buildInsight(
        {
          type: "wip_overload",
          subject: { kind: "agent", ref: owner },
          impact: 0.4 + 0.6 * ratio(items.length - t.wipLimit, t.wipLimit),
          urgency: urgencyFromAge(items.length / t.wipLimit - 1),
          confidence: 0.8 * itemsCompleteness(snapshot),
          headline: `${owner} has ${items.length} items in progress (limit ${t.wipLimit})`,
          evidence: [{ metric: "in_progress_items", value: items.length, threshold: t.wipLimit }],
          related: items.slice(0, 5).map(issueSubject),
          roles: ["em", "orchestrator"],
          next,
        },
        policy,
        now
      );
    }
  );
};
