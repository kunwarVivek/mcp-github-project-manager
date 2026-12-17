import type {
  AnalyticsResultBase,
  CycleTimeResult,
  ProjectSummaryResult,
  SprintBurndownResult,
  SprintVelocityResult,
  ThroughputResult,
} from "../domain/analytics-types";
import type { NextAction } from "../domain/contract/actions";
import { countOf, plural } from "../domain/text";

/** The brief-envelope fields a legacy analytics report adds to its numbers. */
export type AnalyticsVerdict = Pick<AnalyticsResultBase, "verdict" | "caveats" | "nextActions">;

/** Below this many finished items a mean/median/p90 is an anecdote, not a statistic. */
export const MIN_ITEM_SAMPLE = 5;
/** Below this many finished sprints an average velocity is not a forecast. */
export const MIN_SPRINT_SAMPLE = 3;

/** A report before its verdict is derived. */
type Figures<T> = Omit<T, keyof AnalyticsVerdict>;

const TRUNCATION_CAVEAT =
  "The project has more items than were read (page cap); figures are lower bounds.";

function caveatsFor(base: { truncated: boolean }, ...more: Array<string | undefined>): string[] {
  return [...(base.truncated ? [TRUNCATION_CAVEAT] : []), ...more.filter((c) => c !== undefined)];
}

function widen(
  tool: "cycle_time" | "throughput",
  base: { projectId: string },
  sinceDays: number,
  reason: string
): NextAction {
  return {
    tool: "analytics",
    args: { action: tool, projectId: base.projectId, sinceDays: sinceDays * 3 },
    effect: "read",
    reason,
  };
}

export function velocityVerdict(r: Figures<SprintVelocityResult>): AnalyticsVerdict {
  const finished = r.iterations.filter((i) => !i.inProgress).length;
  const sample =
    finished < MIN_SPRINT_SAMPLE
      ? `Only ${countOf(finished, "finished sprint")}: not enough data to forecast from this average.`
      : undefined;
  const verdict =
    r.averageCompleted === null
      ? "No finished sprint yet, so there is no velocity."
      : `Velocity averages ${r.averageCompleted} ${r.unit} per sprint over ${countOf(finished, "finished sprint")}${sample ? " (not enough data)" : ""}.`;
  const nextActions: NextAction[] = [
    {
      tool: "analytics",
      args: { action: "sprint_plan_preview", projectId: r.projectId },
      effect: "read",
      reason:
        r.averageCompleted === null
          ? "Plan the next sprint with an explicit capacity until velocity history exists."
          : "Fit ready work into the next sprint using this velocity.",
    },
  ];
  return { verdict, caveats: caveatsFor(r, sample), nextActions };
}

export function burndownVerdict(r: Figures<SprintBurndownResult>): AnalyticsVerdict {
  if (r.iteration === null) {
    return {
      verdict: "No iteration found to draw a burndown for.",
      caveats: caveatsFor(r),
      nextActions: [
        {
          tool: "analytics",
          args: { action: "sprint_velocity", projectId: r.projectId },
          effect: "read",
          reason: "See which iterations have work before asking for a burndown.",
        },
      ],
    };
  }
  const today = [...r.days].reverse().find((d) => d.remaining !== null);
  const verdict =
    today === undefined || today.remaining === null
      ? `${r.iteration.title} has not started: ${r.totalScope} ${r.unit} in scope.`
      : `${r.iteration.title}: ${today.remaining} of ${r.totalScope} ${r.unit} remain against an ideal ${today.ideal} (${today.remaining <= today.ideal ? "on or ahead of the line" : "behind the line"})${r.scopeAdded > 0 ? `; ${r.scopeAdded} ${r.unit} of the scope was added after the start` : ""}.`;
  return {
    verdict,
    caveats: caveatsFor(r),
    nextActions: [
      {
        tool: "analytics",
        args: { action: "sprint_health", projectId: r.projectId, sprintId: r.iteration.id },
        effect: "read",
        reason: "Get the on-track / at-risk judgement and recovery calls for this sprint.",
      },
    ],
  };
}

export function cycleTimeVerdict(r: Figures<CycleTimeResult>): AnalyticsVerdict {
  if (r.count === 0) {
    return {
      verdict: `No item finished in the last ${r.sinceDays} days, so there is no cycle time.`,
      caveats: caveatsFor(r, "Not enough data: 0 finished items in the window."),
      nextActions: [widen("cycle_time", r, r.sinceDays, "Look back over a longer window.")],
    };
  }
  const small = r.count < MIN_ITEM_SAMPLE;
  const sample = small
    ? `Not enough data: only ${countOf(r.count, "finished item")} in the window; mean, median and p90 are not representative.`
    : undefined;
  const verdict = small
    ? `Not enough data: ${countOf(r.count, "item")} finished in ${r.sinceDays} days (median ${r.medianDays} days).`
    : `Median cycle time ${r.medianDays} days, p90 ${r.p90Days} days over ${countOf(r.count, "finished item")}.`;
  return {
    verdict,
    caveats: caveatsFor(r, sample),
    nextActions: small
      ? [widen("cycle_time", r, r.sinceDays, "Look back over a longer window for a bigger sample.")]
      : [
          {
            tool: "analytics",
            args: { action: "throughput", projectId: r.projectId, sinceDays: r.sinceDays },
            effect: "read",
            reason: "Pair cycle time with how many items finish per period.",
          },
        ],
  };
}

export function throughputVerdict(r: Figures<ThroughputResult>): AnalyticsVerdict {
  const small = r.totalClosed < MIN_ITEM_SAMPLE;
  const sample = small
    ? `Not enough data: only ${countOf(r.totalClosed, "finished item")} in the window.`
    : undefined;
  const perBucket = r.buckets.length === 0 ? 0 : r.totalClosed / r.buckets.length;
  const verdict = small
    ? `Not enough data: ${countOf(r.totalClosed, "item")} finished in ${r.sinceDays} days.`
    : `${countOf(r.totalClosed, "item")} finished in ${r.sinceDays} days, about ${Math.round(perBucket * 10) / 10} per ${r.bucket}.`;
  return {
    verdict,
    caveats: caveatsFor(r, sample),
    nextActions: small
      ? [widen("throughput", r, r.sinceDays, "Look back over a longer window for a bigger sample.")]
      : [
          {
            tool: "analytics",
            args: { action: "milestone_health", projectId: r.projectId },
            effect: "read",
            reason: "Check whether this throughput lands the open milestones on time.",
          },
        ],
  };
}

export function summaryVerdict(r: Figures<ProjectSummaryResult>): AnalyticsVerdict {
  const total = r.openItems + r.closedItems;
  const pct = total === 0 ? 0 : Math.round((r.closedItems / total) * 100);
  const live = r.overdueMilestones.filter((m) => m.openItems > 0);
  const verdict =
    total === 0
      ? "The project has no items."
      : `${r.closedItems} of ${countOf(total, "item")} done (${pct}%); ${
          live.length === 0
            ? "no overdue milestone has open work."
            : `${countOf(live.length, "overdue milestone")} ${plural(live.length, "has", "have")} open work.`
        }`;
  const nextActions: NextAction[] =
    live.length > 0
      ? [
          {
            tool: "manage_milestones",
            args: { action: "get_overdue" },
            effect: "read",
            reason: "List the overdue milestones that still hold open work.",
          },
        ]
      : [
          {
            tool: "analytics",
            args: { action: "status_draft", projectId: r.projectId },
            effect: "read",
            reason: "Draft the status update with a verdict for the project.",
          },
        ];
  return {
    verdict,
    caveats: caveatsFor(
      r,
      total > 0 && total < MIN_ITEM_SAMPLE
        ? `Not enough data: the project has only ${countOf(total, "item")}.`
        : undefined
    ),
    nextActions,
  };
}
