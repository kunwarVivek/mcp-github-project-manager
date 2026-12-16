import {
  buildExecSummary,
  type ExecSummary,
  type ExecSummaryBrief,
  type ExecVerdict,
  type HealthVerdict,
  type MilestoneHealth,
  worstVerdict,
} from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import {
  costPerOutcome,
  type DailyDigest,
  dayIndex,
  deltaVsPrevious,
  forecastDrift,
  orderedSeries,
} from "../../domain/history";
import type { ProjectSnapshot, SnapshotMilestone } from "../../domain/insights/snapshot";
import { countOf } from "../../domain/text";
import { fleetBudget } from "./fleet-budget";
import { isComplete, MS_PER_DAY, snapshotCaveats } from "./helpers";
import { judgeMilestone } from "./milestone-health";
import { envelope, nearestDueMilestone } from "./shared";
import type { BriefDeps } from "./types";

const HISTORY_DAYS = 30;
const TREND_DAYS = 7;
const COST_WINDOW_DAYS = 14;
const DECISION_LIMIT = 20;

const LABEL: Record<ExecVerdict, string> = {
  on_track: "on track",
  at_risk: "at risk",
  off_track: "off track",
  unknown: "unconfirmed",
};

/** Lower is more urgent: the order reasons are listed in. */
const SEVERITY: Record<ExecVerdict, number> = { off_track: 0, at_risk: 1, unknown: 2, on_track: 3 };

interface Reason {
  severity: ExecVerdict;
  text: string;
}

type ExecTrend = NonNullable<ExecSummary["trend"]>;

const asExec = (verdict: HealthVerdict): ExecVerdict => (verdict === "done" ? "on_track" : verdict);

/**
 * One verdict on whether the nearest-due open milestone lands, with at most three reasons,
 * what the fleet spends against it, and the decisions waiting on an exec. Figures come from
 * the snapshot, the fleet budgets and (when recorded) the daily history; whatever cannot be
 * measured is left out and named in the caveats.
 */
export async function execSummary(deps: BriefDeps, projectId: string): Promise<ExecSummaryBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const caveats = snapshotCaveats(snapshot);
  const nextActions: NextAction[] = [];
  const reasons: Reason[] = [];

  const series = await readSeries(deps, projectId, caveats);
  const target = nearestDueMilestone(snapshot.milestones, now);
  const health = target === undefined ? undefined : judgeMilestone(deps, snapshot, target, now);
  const parts: HealthVerdict[] = [];

  if (health !== undefined && target !== undefined) {
    if (health.verdict !== "unknown") parts.push(health.verdict);
    reasons.push({
      severity: asExec(health.verdict),
      text: `"${target.title}": ${health.rationale}`,
    });
    if (health.verdict === "off_track" || health.verdict === "at_risk") {
      nextActions.push(...health.nextActions);
    }
  } else {
    caveats.push("No open milestone: there is no release to forecast.");
    reasons.push({ severity: "unknown", text: "No open milestone to forecast a release against." });
  }

  const overdue = overdueOthers(snapshot, target, now);
  if (overdue.length > 0) {
    parts.push("at_risk");
    reasons.push({
      severity: "at_risk",
      text: `${countOf(overdue.length, "other open milestone")} past due with open work: ${overdue
        .slice(0, 3)
        .map((m) => `"${m.title}"`)
        .join(", ")}.`,
    });
  }

  const spend = await measureSpend(deps, projectId, series, target, now, caveats);
  if (spend.verdict !== undefined) parts.push(spend.verdict);
  if (spend.reason !== undefined) reasons.push(spend.reason);
  nextActions.push(...spend.nextActions);

  const decisions = await readDecisions(deps, projectId, caveats);
  if (decisions.length > 0) {
    reasons.push({
      severity: "at_risk",
      text: `${countOf(decisions.length, "decision")} waiting on an exec: ${decisions[0]?.question}`,
    });
  }

  const trend = trendOf(series, target?.number, caveats);
  if (trend?.slipDaysDelta7d !== undefined && trend.slipDaysDelta7d > 0 && target !== undefined) {
    reasons.push({
      severity: "at_risk",
      text: `The forecast for "${target.title}" moved ${countOf(trend.slipDaysDelta7d, "day")} later in the last week.`,
    });
  }

  let verdict: ExecVerdict = asExec(worstVerdict(parts));
  // Spend alone being fine says nothing about the schedule: without a forecast it stays unconfirmed.
  if (verdict === "on_track" && (health === undefined || health.verdict === "unknown")) {
    verdict = "unknown";
  }
  if (!isComplete(snapshot)) {
    verdict = "unknown";
    caveats.push(
      "The project read was capped, so counts are lower bounds: the verdict is unconfirmed rather than a guess."
    );
    reasons.push({
      severity: "unknown",
      text: "The project read was capped; counts are lower bounds.",
    });
  }

  reasons.sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity]);
  const headline =
    target === undefined || health === undefined
      ? "No open milestone: nothing to judge a release against."
      : `"${target.title}" is ${LABEL[verdict]}: ${health.rationale}`;

  const summary = buildExecSummary({
    verdict,
    headline,
    reasons: reasons.map((r) => r.text),
    ...(target !== undefined && health !== undefined
      ? { milestone: milestoneOf(target, health) }
      : {}),
    spend: spend.figures,
    decisions,
    ...(trend !== undefined ? { trend } : {}),
  });
  return { ...envelope(snapshot, now, caveats, nextActions), ...summary };
}

async function readSeries(
  deps: BriefDeps,
  projectId: string,
  caveats: string[]
): Promise<DailyDigest[]> {
  if (deps.history === undefined) {
    caveats.push("History is not available, so burn, cost per item and trends are not reported.");
    return [];
  }
  try {
    return orderedSeries(await deps.history.series(projectId, HISTORY_DAYS));
  } catch (error) {
    caveats.push(
      `History could not be read: ${error instanceof Error ? error.message : String(error)}`
    );
    return [];
  }
}

async function readDecisions(deps: BriefDeps, projectId: string, caveats: string[]) {
  if (deps.insights === undefined) {
    caveats.push("Insights are not available, so pending decisions are not listed.");
    return [];
  }
  try {
    const digest = await deps.insights.list({ projectId, role: "exec", limit: DECISION_LIMIT });
    return digest.items.flatMap((i) => (i.decision === undefined ? [] : [i.decision]));
  } catch (error) {
    caveats.push(
      `Pending decisions could not be read: ${error instanceof Error ? error.message : String(error)}`
    );
    return [];
  }
}

function overdueOthers(
  snapshot: ProjectSnapshot,
  target: SnapshotMilestone | undefined,
  now: Date
): SnapshotMilestone[] {
  return snapshot.milestones.filter(
    (m) =>
      m.state === "open" &&
      m.number !== target?.number &&
      m.openIssues > 0 &&
      m.dueOn !== undefined &&
      Date.parse(m.dueOn) < now.getTime()
  );
}

function milestoneOf(m: SnapshotMilestone, health: MilestoneHealth) {
  return {
    number: m.number,
    title: m.title,
    ...(m.dueOn !== undefined ? { dueOn: m.dueOn } : {}),
    ...(health.projectedFinish !== undefined ? { forecastAt: health.projectedFinish } : {}),
    ...(health.slipDays !== undefined ? { slipDays: health.slipDays } : {}),
  };
}

interface Spend {
  figures: Parameters<typeof buildExecSummary>[0]["spend"];
  verdict?: HealthVerdict;
  reason?: Reason;
  nextActions: NextAction[];
}

async function measureSpend(
  deps: BriefDeps,
  projectId: string,
  series: readonly DailyDigest[],
  target: SnapshotMilestone | undefined,
  now: Date,
  caveats: string[]
): Promise<Spend> {
  const { fleet } = await fleetBudget(deps, projectId);
  const used = fleet.usedTokens;
  const total = fleet.totalTokens;
  const figures: Spend["figures"] = { usedTokens: used, totalTokens: total };
  if (fleet.owners.length === 0) {
    caveats.push("No agent has a budget, so spend is not measured.");
    return { figures, nextActions: [] };
  }

  // Burn per budget owner: its recorded history when two days exist, else its own linear rate.
  // An owner without history is never dropped: leaving it out would understate the burn and
  // push the runs-out date later than the evidence supports.
  let burnPerDay: number | undefined;
  let fromHistory = 0;
  let linear = 0;
  for (const owner of fleet.owners) {
    const recorded = burnOf(series, owner.agentId);
    if (recorded !== undefined) {
      burnPerDay = (burnPerDay ?? 0) + recorded;
      fromHistory += 1;
      continue;
    }
    if (owner.projectedExhaustionAt === undefined) continue;
    const days = (Date.parse(owner.projectedExhaustionAt) - now.getTime()) / MS_PER_DAY;
    if (days > 0) {
      burnPerDay = (burnPerDay ?? 0) + (owner.totalTokens - owner.usedTokens) / days;
      linear += 1;
    }
  }
  if (fromHistory > 0 && linear > 0) {
    caveats.push(
      `Burn is measured from history for ${fromHistory} of ${fleet.owners.length} budget owners; the other ${linear} use a linear rate (tokens used over the time since the budget window began) because history holds under two days for them.`
    );
  } else if (fromHistory > 0 && fromHistory < fleet.owners.length) {
    caveats.push(
      `Burn is measured for ${fromHistory} of ${fleet.owners.length} budget owners (the others have under two recorded days and no spend to project): it is a lower bound.`
    );
  } else if (linear > 0) {
    caveats.push(
      "Burn is linear (tokens used over the time since each budget window began) because history holds under two days for the budgets."
    );
  }
  if (burnPerDay !== undefined) figures.burnPerDay = Math.round(burnPerDay);

  const cost = costPerOutcome(series, COST_WINDOW_DAYS);
  if (cost?.tokensPerClosedItem !== undefined) {
    figures.costPerClosedItem = Math.round(cost.tokensPerClosedItem);
    if (cost.missingDays > 0) {
      caveats.push(
        `Cost per closed item covers the recorded days only (${countOf(cost.missingDays, "day")} of the last ${COST_WINDOW_DAYS} have no record).`
      );
    }
  } else {
    caveats.push("Cost per closed item needs recorded history with spend and closed items.");
  }

  const exhausted = total > 0 && used >= total;
  if (exhausted) figures.projectedExhaustionAt = now.toISOString();
  else if (burnPerDay !== undefined && burnPerDay > 0) {
    figures.projectedExhaustionAt = new Date(
      now.getTime() + ((total - used) / burnPerDay) * MS_PER_DAY
    ).toISOString();
  }

  const nextActions: NextAction[] = [];
  const worst = fleet.owners[0];
  if (worst !== undefined && worst.state !== "ok") {
    nextActions.push({
      tool: "insights",
      args: { action: "list", role: "exec", projectId },
      effect: "read",
      reason: `${worst.agentId} is at ${worst.usagePercent}% of its budget: see the budget insights and the decisions waiting.`,
    });
  }

  const openWork = (target?.openIssues ?? 0) > 0;
  const due = target?.dueOn === undefined ? undefined : Date.parse(target.dueOn);
  const exhaustion =
    figures.projectedExhaustionAt === undefined
      ? undefined
      : Date.parse(figures.projectedExhaustionAt);
  const runsOut = exhaustion !== undefined && due !== undefined && exhaustion < due;
  if (exhausted && openWork) {
    return {
      figures,
      verdict: "off_track",
      reason: {
        severity: "off_track",
        text: `The fleet budget is spent (${used} of ${total} tokens) with ${countOf(target?.openIssues ?? 0, "item")} still open.`,
      },
      nextActions,
    };
  }
  if (runsOut && target !== undefined) {
    return {
      figures,
      verdict: "at_risk",
      reason: {
        severity: "at_risk",
        text: `At ${figures.burnPerDay} tokens/day the budget runs out on ${figures.projectedExhaustionAt?.slice(0, 10)}, before "${target.title}" is due on ${target.dueOn?.slice(0, 10)}.`,
      },
      nextActions,
    };
  }
  const measured = burnPerDay !== undefined || exhausted;
  return { figures, ...(measured ? { verdict: "on_track" as const } : {}), nextActions };
}

function burnOf(series: readonly DailyDigest[], ownerId: string): number | undefined {
  const points = series.flatMap((d) => {
    const b = d.budgets.find((x) => x.ownerId === ownerId);
    return b === undefined ? [] : [{ day: d.day, used: b.usedTokens }];
  });
  const first = points[0];
  const last = points[points.length - 1];
  if (first === undefined || last === undefined || points.length < 2) return undefined;
  // Spend only grows; a drop is a budget reset, not negative spend.
  let added = 0;
  for (let i = 1; i < points.length; i++) {
    added += Math.max(0, (points[i]?.used ?? 0) - (points[i - 1]?.used ?? 0));
  }
  return added / Math.max(1, dayIndex(last.day) - dayIndex(first.day));
}

function trendOf(
  series: readonly DailyDigest[],
  milestoneNumber: number | undefined,
  caveats: string[]
): ExecTrend | undefined {
  if (series.length < 2) {
    caveats.push("Trends need at least two recorded days of history.");
    return undefined;
  }
  const trend: ExecTrend = {};
  if (milestoneNumber !== undefined) {
    const latest = series[series.length - 1] as DailyDigest;
    const recent = series.filter((d) => dayIndex(d.day) >= dayIndex(latest.day) - TREND_DAYS);
    const drift = forecastDrift(recent, milestoneNumber);
    if (drift !== undefined) trend.slipDaysDelta7d = Math.round(drift.driftDays * 10) / 10;
  }
  const open = deltaVsPrevious(series, "open", TREND_DAYS);
  const closed = deltaVsPrevious(series, "closed", TREND_DAYS);
  if (open !== undefined && closed !== undefined) trend.scopeAdded7d = open.delta + closed.delta;
  const throughput = throughputDelta(series);
  if (throughput !== undefined) trend.throughputDelta7d = throughput;
  if (Object.keys(trend).length === 0) {
    caveats.push("History is too short to compare the last week with the one before.");
    return undefined;
  }
  return trend;
}

/** Items closed per week, last 7 days vs the 7 before, each averaged over its recorded days. */
function throughputDelta(series: readonly DailyDigest[]): number | undefined {
  const latest = series[series.length - 1];
  if (latest === undefined) return undefined;
  const end = dayIndex(latest.day);
  const inRange = (from: number, to: number) =>
    series.filter((d) => dayIndex(d.day) > from && dayIndex(d.day) <= to);
  const current = inRange(end - TREND_DAYS, end);
  const previous = inRange(end - 2 * TREND_DAYS, end - TREND_DAYS);
  if (current.length === 0 || previous.length === 0) return undefined;
  const mean = (days: DailyDigest[]) => days.reduce((s, d) => s + d.closedToday, 0) / days.length;
  return Math.round((mean(current) - mean(previous)) * TREND_DAYS * 10) / 10;
}
