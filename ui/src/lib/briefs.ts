import type {
  FleetBudget,
  FleetBudgetOwner,
  HealthVerdict,
  MilestoneHealth,
  ReleaseBlocker,
  SwarmAttentionRow,
} from "../../../src/domain/briefs";
import type { NextAction } from "../../../src/domain/contract/actions";
import { type ToolCallModel, toolCallModel } from "./digest";
import {
  clampPercent,
  formatDate,
  formatMinutes,
  formatRelative,
  formatTokens,
  pluralize,
} from "./format";
import { milestoneHref } from "./routes";

export type Tone = "good" | "warn" | "bad" | "neutral";

const VERDICT: Record<HealthVerdict, { label: string; tone: Tone }> = {
  on_track: { label: "On track", tone: "good" },
  done: { label: "Done", tone: "good" },
  at_risk: { label: "At risk", tone: "warn" },
  off_track: { label: "Off track", tone: "bad" },
  unknown: { label: "Unknown", tone: "neutral" },
};

export function verdictBadge(verdict: HealthVerdict): { label: string; tone: Tone } {
  return VERDICT[verdict];
}

export interface MilestoneRowModel {
  key: string;
  title: string;
  /** The milestone's detail route; absent when the brief carries no milestone number. */
  href?: string;
  due: string;
  percent: number;
  progress: string;
  verdict: HealthVerdict;
  rationale: string;
  slip?: string;
  /** Commitment notes from recorded history; empty when none is recorded. */
  history: string[];
  actions: ToolCallModel[];
}

function commitmentNotes(m: MilestoneHealth): string[] {
  const notes: string[] = [];
  if (m.slipDelta7d !== undefined && m.slipDelta7d > 0) {
    notes.push(`Slipped ${pluralize(m.slipDelta7d, "day")} in the last 7 days`);
  }
  if (
    m.scopeAddedSinceBaseline !== undefined &&
    m.scopeAddedSinceBaseline > 0 &&
    m.scopeBaselineDay !== undefined
  ) {
    notes.push(`Scope +${m.scopeAddedSinceBaseline} since ${formatDate(m.scopeBaselineDay)}`);
  }
  if (
    m.originalDueOn !== undefined &&
    m.milestone.dueOn !== undefined &&
    m.originalDueOn !== m.milestone.dueOn
  ) {
    notes.push(`Originally due ${formatDate(m.originalDueOn)}`);
  }
  return notes;
}

export function milestoneRows(
  milestones: Array<MilestoneHealth & { nextActions: NextAction[] }>
): MilestoneRowModel[] {
  return milestones.map((m) => ({
    key: String(m.milestone.number ?? m.milestone.title),
    title: m.milestone.title,
    href: m.milestone.number === undefined ? undefined : milestoneHref(m.milestone.number),
    due:
      m.daysOverdue !== undefined
        ? `${formatDate(m.milestone.dueOn ?? "")}, ${pluralize(m.daysOverdue, "day")} overdue`
        : m.milestone.dueOn !== undefined
          ? formatDate(m.milestone.dueOn)
          : "No due date",
    percent: clampPercent(m.progress.percent),
    progress: `${m.progress.closed} of ${m.progress.open + m.progress.closed} closed`,
    verdict: m.verdict,
    rationale: m.rationale,
    slip:
      m.slipDays !== undefined && m.slipDays > 0 && m.projectedFinish !== undefined
        ? `Projected ${formatDate(m.projectedFinish)}, ${pluralize(m.slipDays, "day")} late`
        : undefined,
    history: commitmentNotes(m),
    actions: m.nextActions.map(toolCallModel),
  }));
}

export interface BlockerGroupModel {
  kind: ReleaseBlocker["kind"];
  label: string;
  items: Array<{ ref: string; reason: string; action?: ToolCallModel }>;
}

const BLOCKER_LABEL: Record<ReleaseBlocker["kind"], string> = {
  open_issue: "Open issues",
  open_pr: "Open pull requests",
  failing_ci: "Failing CI",
  unreviewed_pr: "Unreviewed pull requests",
  missing_notes: "Missing release notes",
};

/** Blockers grouped by kind, groups in the order a release manager clears them. */
export function groupBlockers(blocking: readonly ReleaseBlocker[]): BlockerGroupModel[] {
  const order: ReleaseBlocker["kind"][] = [
    "failing_ci",
    "unreviewed_pr",
    "open_pr",
    "open_issue",
    "missing_notes",
  ];
  return order
    .map((kind) => ({
      kind,
      label: BLOCKER_LABEL[kind],
      items: blocking
        .filter((b) => b.kind === kind)
        .map((b) => ({
          ref: b.ref,
          reason: b.reason,
          action: b.next ? toolCallModel(b.next) : undefined,
        })),
    }))
    .filter((group) => group.items.length > 0);
}

const REASON_LABEL: Record<SwarmAttentionRow["reason"], string> = {
  stale: "Stale",
  blocked: "Blocked",
  budget_warning: "Budget warning",
  budget_exhausted: "Budget exhausted",
  idle_with_work_available: "Idle, work available",
};

export interface AgentAttentionRow {
  agentId: string;
  reasons: Array<{ label: string; detail: string; since?: string }>;
  actions: ToolCallModel[];
}

/** One row per agent, however many reasons it has; the agent's actions are de-duplicated by call. */
export function groupAttentionByAgent(rows: readonly SwarmAttentionRow[]): AgentAttentionRow[] {
  const byAgent = new Map<string, AgentAttentionRow>();
  for (const row of rows) {
    const entry = byAgent.get(row.agentId) ?? { agentId: row.agentId, reasons: [], actions: [] };
    entry.reasons.push({
      label: REASON_LABEL[row.reason],
      detail: row.detail ?? "",
      since: row.sinceMinutes === undefined ? undefined : formatMinutes(row.sinceMinutes),
    });
    for (const next of (row.next ?? []).map(toolCallModel)) {
      if (!entry.actions.some((a) => a.text === next.text)) entry.actions.push(next);
    }
    byAgent.set(row.agentId, entry);
  }
  return [...byAgent.values()];
}

export interface BudgetRowModel {
  agentId: string;
  /** 0..100, for the meter only; `usageLabel` carries the true figure. */
  meterPercent: number;
  usageLabel: string;
  tokens: string;
  state: FleetBudgetOwner["state"];
  tone: Tone;
  projection?: string;
}

export function budgetRows(
  fleet: Pick<FleetBudget, "owners">,
  now: Date = new Date()
): BudgetRowModel[] {
  const tone = { ok: "good", warning: "warn", exhausted: "bad" } as const;
  return fleet.owners.map((owner) => ({
    agentId: owner.agentId,
    meterPercent: clampPercent(owner.usagePercent),
    usageLabel: `${owner.usagePercent}%`,
    tokens: `${formatTokens(owner.usedTokens)} of ${formatTokens(owner.totalTokens)}`,
    state: owner.state,
    tone: tone[owner.state],
    projection:
      owner.projectedExhaustionAt === undefined
        ? undefined
        : `Runs out ${formatRelative(owner.projectedExhaustionAt, now)}`,
  }));
}
