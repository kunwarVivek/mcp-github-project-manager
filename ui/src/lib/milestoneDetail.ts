import type { HealthVerdict, ReleaseBlocker, ReleaseGate } from "../../../src/domain/briefs";
import type { DashboardMilestone } from "../../../src/domain/dashboard/api";
import { type Tone, verdictBadge } from "./briefs";
import { type ToolCallModel, toolCallModel } from "./digest";
import { clampPercent, formatDate, formatRelative, pluralize } from "./format";

export interface MilestoneForecast {
  verdict: HealthVerdict;
  label: string;
  tone: Tone;
  rationale: string;
  /** "Due 14 Jan (in 6 d)" or "No due date". */
  due: string;
  /** "Projected 20 Jan, 6 days late". */
  projected?: string;
  /** "1.4 items/day (a lower bound: the history was capped)". */
  pace?: string;
  percent: number;
  progress: string;
}

/** Forecast against the due date; the health brief when the project is known, else what the counts alone allow. */
export function milestoneForecast(detail: DashboardMilestone, now: Date): MilestoneForecast {
  const { metrics, health } = detail;
  const due =
    metrics.dueDate === undefined
      ? "No due date"
      : `Due ${formatDate(metrics.dueDate)} (${formatRelative(metrics.dueDate, now)})`;
  const progress = `${metrics.closedIssues} of ${metrics.totalIssues} closed`;
  const percent = clampPercent(metrics.completionPercentage);
  if (health === undefined) {
    const verdict: HealthVerdict = metrics.isOverdue
      ? "off_track"
      : metrics.isAtRisk
        ? "at_risk"
        : "unknown";
    return {
      verdict,
      ...verdictBadge(verdict),
      rationale: metrics.isOverdue
        ? `${pluralize(metrics.openIssues, "item")} still open, ${pluralize(metrics.daysOverdue ?? 0, "day")} past due.`
        : "No delivery forecast: the project history is not available for this milestone.",
      due,
      percent,
      progress,
    };
  }
  const projected =
    health.projectedFinish === undefined
      ? undefined
      : health.slipDays !== undefined && health.slipDays > 0
        ? `Projected ${formatDate(health.projectedFinish)}, ${pluralize(health.slipDays, "day")} late`
        : `Projected ${formatDate(health.projectedFinish)}, in time`;
  const pace =
    health.throughputPerDay === undefined
      ? undefined
      : `${health.throughputPerDay.toFixed(1)} items/day${health.throughputLowerBound ? " (a lower bound: the closed history was capped)" : ""}`;
  return {
    verdict: health.verdict,
    ...verdictBadge(health.verdict),
    rationale: health.rationale,
    due,
    projected,
    pace,
    percent,
    progress,
  };
}

export interface GateModel {
  gate: ReleaseGate["gate"];
  title: string;
  status: ReleaseGate["status"];
  statusLabel: string;
  tone: Tone;
  blockers: Array<{
    ref: string;
    reason: string;
    priority?: string;
    age?: string;
    call?: ToolCallModel;
  }>;
  more: number;
}

const GATE_TITLE: Record<ReleaseGate["gate"], string> = {
  scope: "Scope: open work",
  ci: "CI: failing checks",
  review: "Review: waiting on a reviewer",
  notes: "Notes: release notes written",
};
const GATE_ORDER: ReleaseGate["gate"][] = ["ci", "review", "scope", "notes"];
const GATE_STATUS: Record<ReleaseGate["status"], { label: string; tone: Tone }> = {
  fail: { label: "Blocking", tone: "bad" },
  unknown: { label: "Not established", tone: "warn" },
  pass: { label: "Clear", tone: "good" },
};
const GATE_OF_KIND: Record<ReleaseBlocker["kind"], ReleaseGate["gate"]> = {
  failing_ci: "ci",
  unreviewed_pr: "review",
  open_pr: "scope",
  open_issue: "scope",
  missing_notes: "notes",
};

function ageLabel(hours: number | undefined): string | undefined {
  if (hours === undefined) return undefined;
  return hours < 48 ? `${Math.round(hours)} h old` : `${Math.round(hours / 24)} d old`;
}

/**
 * Release readiness as gates, failing ones first. A server without gate data sends only the flat
 * blocker list; it is folded into the same three gates so the page has one shape.
 */
export function gateModels(readiness: {
  gates?: ReleaseGate[];
  blocking: ReleaseBlocker[];
}): GateModel[] {
  const gates: ReleaseGate[] =
    readiness.gates ??
    GATE_ORDER.map((gate) => {
      const blockers = readiness.blocking.filter((b) => GATE_OF_KIND[b.kind] === gate);
      return {
        gate,
        status: blockers.length > 0 ? ("fail" as const) : ("pass" as const),
        blockers: blockers.slice(0, 5).map((b) => ({ ref: b.ref, reason: b.reason, next: b.next })),
        more: Math.max(0, blockers.length - 5),
      };
    });
  const rank = { fail: 0, unknown: 1, pass: 2 } as const;
  return gates
    .map((g) => ({
      gate: g.gate,
      title: GATE_TITLE[g.gate],
      status: g.status,
      statusLabel: GATE_STATUS[g.status].label,
      tone: GATE_STATUS[g.status].tone,
      blockers: g.blockers.map((b) => ({
        ref: b.ref,
        reason: b.reason,
        priority: b.priority,
        age: ageLabel(b.ageHours),
        call: b.next === undefined ? undefined : toolCallModel(b.next),
      })),
      more: g.more,
    }))
    .sort(
      (a, b) =>
        rank[a.status] - rank[b.status] || GATE_ORDER.indexOf(a.gate) - GATE_ORDER.indexOf(b.gate)
    );
}

export interface ScopeChangeModel {
  label: string;
  growing: boolean;
  detail: string;
}

/** Size now against the earliest recorded day; absent when history does not cover the window. */
export function scopeChange(
  change: { sinceDay: string; was: number; now: number; added: number } | undefined
): ScopeChangeModel | undefined {
  if (change === undefined) return undefined;
  const delta = change.now - change.was;
  return {
    label:
      delta > 0
        ? `Grew by ${pluralize(delta, "item")}`
        : delta < 0
          ? `Shrank by ${pluralize(-delta, "item")}`
          : "Unchanged",
    growing: delta > 0,
    detail: `${change.was} items on ${formatDate(change.sinceDay)}, ${change.now} now; ${pluralize(change.added, "item")} added in the window.`,
  };
}
