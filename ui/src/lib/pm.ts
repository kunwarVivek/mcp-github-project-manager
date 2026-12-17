import type {
  BacklogHealthBrief,
  BlockedByCause,
  BlockedCause,
  IssueRef,
  PrdFunnelBrief,
  PrdStage,
  ReleaseGate,
  SprintBriefItem,
  SprintGroups,
  SprintPlanPreviewBrief,
  StandupBrief,
  StatusDelta,
} from "../../../src/domain/briefs";
import type { Tone } from "./briefs";
import { type ToolCallModel, toolCallModel } from "./digest";
import { formatMinutes, formatRelative, humanize, pluralize } from "./format";

// ---------------------------------------------------------------- standup

export type StandupKey = "newlyBlocked" | "newRisks" | "inReview" | "shipped" | "resolvedRisks";

export interface StandupSection {
  key: StandupKey;
  title: string;
  tone: Tone;
  note: string;
  items: IssueRef[];
}

const STANDUP_ORDER: ReadonlyArray<{
  key: StandupKey;
  title: string;
  tone: Tone;
  note: string;
}> = [
  {
    key: "newlyBlocked",
    title: "Newly blocked",
    tone: "bad",
    note: "Stopped since the last standup.",
  },
  { key: "newRisks", title: "New risks", tone: "warn", note: "Raised since the last standup." },
  { key: "inReview", title: "In review", tone: "neutral", note: "Waiting on a reviewer." },
  { key: "shipped", title: "Shipped", tone: "good", note: "Closed since the last standup." },
  { key: "resolvedRisks", title: "Risks resolved", tone: "good", note: "No longer raised." },
];

/**
 * The standup as sections, trouble before good news: what stopped, what is new at risk, what
 * waits for review, then what shipped. Sections with nothing in them are left out.
 */
export function standupSections(brief: StandupBrief): StandupSection[] {
  return STANDUP_ORDER.map((def) => ({ ...def, items: brief[def.key] })).filter(
    (section) => section.items.length > 0
  );
}

export interface StandupSummary {
  since: string;
  /** "2 newly blocked, 1 new risk, 4 shipped". */
  line: string;
  decisions: number;
  quiet: boolean;
}

export function standupSummary(brief: StandupBrief, now: Date): StandupSummary {
  const parts = [
    brief.newlyBlocked.length > 0 && `${brief.newlyBlocked.length} newly blocked`,
    brief.newRisks.length > 0 && pluralize(brief.newRisks.length, "new risk"),
    brief.inReview.length > 0 && `${brief.inReview.length} in review`,
    brief.shipped.length > 0 && `${brief.shipped.length} shipped`,
  ].filter((part): part is string => part !== false);
  return {
    since: formatRelative(brief.since, now),
    line: parts.length > 0 ? parts.join(", ") : "Nothing changed",
    decisions: brief.decisionsNeeded.length,
    quiet: parts.length === 0 && brief.decisionsNeeded.length === 0,
  };
}

// ---------------------------------------------------------------- sprint

export type SprintGroupKey = keyof SprintGroups;

const SPRINT_GROUP_ORDER: ReadonlyArray<{ key: SprintGroupKey; title: string; note: string }> = [
  { key: "blocked", title: "Blocked", note: "Cannot move until something else does." },
  { key: "unclaimed", title: "Unclaimed", note: "In the sprint, nobody has taken them." },
  { key: "idle", title: "Idle", note: "Claimed but quiet." },
  { key: "inReview", title: "In review", note: "Waiting on a reviewer." },
  { key: "inProgress", title: "In progress", note: "Moving." },
];

export interface SprintItemView {
  number: number;
  title: string;
  owner?: string;
  age: string;
  reason?: string;
}

export interface SprintGroupView {
  key: SprintGroupKey;
  title: string;
  note: string;
  items: SprintItemView[];
}

const itemView = (item: SprintBriefItem): SprintItemView => ({
  number: item.number,
  title: item.title,
  owner: item.owner,
  age: formatMinutes(item.ageHours * 60),
  reason: item.reason,
});

/** Open sprint work by state, the states that need the PM's decision first. Oldest item first within a state. */
export function sprintGroupViews(groups: SprintGroups): SprintGroupView[] {
  return SPRINT_GROUP_ORDER.map((def) => ({
    ...def,
    items: [...groups[def.key]].sort((a, b) => b.ageHours - a.ageHours).map(itemView),
  }));
}

export const CAUSE_LABEL: Record<BlockedCause, string> = {
  dependency: "Waiting on another task",
  review: "Waiting on review",
  ci_red: "CI is red",
  agent_blocked: "Agent is blocked",
  decision: "Waiting on a decision",
};

export interface BlockedCauseView {
  key: string;
  cause: string;
  root: string;
  owner?: string;
  blocked: IssueRef[];
}

/** One row per root cause, the one holding the most work first. */
export function blockedCauseViews(entries: readonly BlockedByCause[]): BlockedCauseView[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => b.entry.blocked.length - a.entry.blocked.length || a.index - b.index)
    .map(({ entry }) => ({
      key: `${entry.cause}:${entry.root}`,
      cause: CAUSE_LABEL[entry.cause],
      root: entry.root,
      owner: entry.owner,
      blocked: entry.blocked,
    }));
}

// ---------------------------------------------------------------- backlog

const BACKLOG_LABEL = {
  unprioritized: "No priority",
  unestimated: "No estimate",
  stale: "Not touched for a month",
  orphaned: "Not attached to a milestone or PRD",
} as const;

export interface BacklogRowModel {
  key: keyof BacklogHealthBrief["counts"];
  label: string;
  count: number;
  percent: number;
  tone: Tone;
  top: IssueRef[];
}

/** Backlog problems, the biggest first; the share is of the whole backlog, so rows are comparable. */
export function backlogRows(
  brief: Pick<BacklogHealthBrief, "total" | "counts" | "top">
): BacklogRowModel[] {
  const keys = Object.keys(BACKLOG_LABEL) as Array<keyof typeof BACKLOG_LABEL>;
  return keys
    .map((key, index) => {
      const count = brief.counts[key];
      const percent = brief.total === 0 ? 0 : Math.round((count / brief.total) * 100);
      const tone: Tone =
        count === 0 ? "good" : percent >= 50 ? "bad" : percent >= 20 ? "warn" : "neutral";
      return {
        index,
        row: { key, label: BACKLOG_LABEL[key], count, percent, tone, top: brief.top[key] },
      };
    })
    .sort((a, b) => b.row.count - a.row.count || a.index - b.index)
    .map(({ row }) => row);
}

// ---------------------------------------------------------------- PRD funnel

export const PRD_STAGE_LABEL: Record<PrdStage, { label: string; note: string }> = {
  drafted: { label: "Drafted", note: "No tasks yet: generate them." },
  tasks_generated: {
    label: "Tasks generated",
    note: "Tasks exist only as a draft: materialize them.",
  },
  materialized: { label: "Materialized", note: "Issues created, nobody has started." },
  in_progress: { label: "In progress", note: "Work is moving." },
  done: { label: "Done", note: "Every task is closed." },
};

/** Earliest stage first: a PRD stuck early is the one waiting on a decision. */
export const PRD_STAGE_ORDER = [
  "drafted",
  "tasks_generated",
  "materialized",
  "in_progress",
  "done",
] as const satisfies readonly PrdStage[];

export interface PrdRowModel {
  number: number;
  title: string;
  tasks: string;
  percent: number;
}

export interface PrdStageModel {
  stage: PrdStage;
  label: string;
  note: string;
  prds: PrdRowModel[];
}

export function prdStages(brief: Pick<PrdFunnelBrief, "prds">): PrdStageModel[] {
  return PRD_STAGE_ORDER.map((stage) => ({
    stage,
    label: PRD_STAGE_LABEL[stage].label,
    note: PRD_STAGE_LABEL[stage].note,
    prds: brief.prds
      .filter((p) => p.stage === stage)
      .map((p) => ({
        number: p.number,
        title: p.title,
        tasks: p.tasks.total === 0 ? "No tasks" : `${p.tasks.closed} of ${p.tasks.total} closed`,
        percent: p.tasks.total === 0 ? 0 : Math.round((p.tasks.closed / p.tasks.total) * 100),
      })),
  }));
}

// ---------------------------------------------------------------- release gates

const GATE_LABEL: Record<ReleaseGate["gate"], string> = {
  scope: "Scope",
  ci: "CI",
  review: "Review",
  notes: "Notes",
};
const GATE_STATUS: Record<ReleaseGate["status"], { label: string; tone: Tone; rank: number }> = {
  fail: { label: "Failing", tone: "bad", rank: 0 },
  unknown: { label: "Unknown", tone: "warn", rank: 1 },
  pass: { label: "Passing", tone: "good", rank: 2 },
};

export interface GateBlockerModel {
  ref: string;
  /** The issue number when `ref` names one, to link to its detail route. */
  number?: number;
  reason: string;
  priority?: string;
  age?: string;
  action?: ToolCallModel;
}

export interface GateModel {
  gate: ReleaseGate["gate"];
  label: string;
  status: string;
  tone: Tone;
  blockers: GateBlockerModel[];
  more: number;
}

/** The issue number in `#12` or `owner/repo#12`; undefined for anything else. */
export function issueNumberOf(ref: string): number | undefined {
  const match = /#(\d+)$/.exec(ref);
  return match === null ? undefined : Number(match[1]);
}

/** Gates with the failing ones first; each blocker carries its age and the call that clears it. */
export function gateModels(gates: readonly ReleaseGate[]): GateModel[] {
  return gates
    .map((gate, index) => ({ gate, index }))
    .sort(
      (a, b) =>
        GATE_STATUS[a.gate.status].rank - GATE_STATUS[b.gate.status].rank || a.index - b.index
    )
    .map(({ gate }) => ({
      gate: gate.gate,
      label: GATE_LABEL[gate.gate],
      status: GATE_STATUS[gate.status].label,
      tone: GATE_STATUS[gate.status].tone,
      more: gate.more,
      blockers: gate.blockers.map((b) => ({
        ref: b.ref,
        number: issueNumberOf(b.ref),
        reason: b.reason,
        priority: b.priority,
        age: b.ageHours === undefined ? undefined : formatMinutes(b.ageHours * 60),
        action: b.next === undefined ? undefined : toolCallModel(b.next),
      })),
    }));
}

// ---------------------------------------------------------------- sprint plan preview

export interface PlanRefView {
  ref: string;
  /** The issue number when `ref` names one, to link to its detail route. */
  number?: number;
}

export interface PlanLeftOutView extends PlanRefView {
  reason: string;
}

export interface PlanPreviewModel {
  /** False when there is neither carry-over nor ready work: nothing to plan. */
  hasPlan: boolean;
  sprint?: string;
  unit: string;
  verdict: { label: string; tone: Tone; reason: string };
  /** "Capacity 21 points from the last 3 sprints" or "Capacity 20 points, set by hand". */
  capacity: string;
  /** Committed share of capacity, 0..100 (clamped), for the meter. */
  percent: number;
  committedLine: string;
  carryOver: PlanRefView[];
  carryOverSize: number;
  /** What goes in, in rank order. */
  proposed: PlanRefView[];
  /** What is left out, each with why. */
  leftOut: PlanLeftOutView[];
  /** Ready work beyond capacity, in the plan's unit; 0 when it all fits. */
  overBy: number;
  /** "4 blocked, 2 already claimed"; empty when everything open is ready. */
  notReadyLine: string;
  unestimated: PlanRefView[];
}

const refView = (ref: string): PlanRefView => ({ ref, number: issueNumberOf(ref) });

/**
 * The proposed sprint plan the PM reviews before committing it: what goes in, how it fits the
 * capacity, what is left out and why. Pure view of the brief; nothing here applies the plan.
 */
export function planPreviewModel(brief: SprintPlanPreviewBrief): PlanPreviewModel {
  const { plan } = brief;
  const unit = plan.unit;
  const reasons = new Map(brief.exclusions.map((e) => [e.ref, e.reason]));
  const hasPlan =
    plan.carryOver.refs.length > 0 || plan.proposed.length > 0 || plan.deferred.length > 0;
  const percent =
    plan.capacity <= 0 ? 0 : Math.min(100, Math.round((plan.committed / plan.capacity) * 100));
  const carryOverflow = Math.max(0, plan.carryOver.size - plan.capacity);
  const verdict: PlanPreviewModel["verdict"] = !hasPlan
    ? { label: "Nothing to plan", tone: "neutral", reason: "No carry-over and no ready work." }
    : carryOverflow > 0
      ? {
          label: "Over capacity",
          tone: "bad",
          reason: `Carry-over alone is ${carryOverflow} ${unit} over the ${plan.capacity} ${unit} of capacity; nothing new fits.`,
        }
      : plan.deferred.length > 0
        ? {
            label: "Full",
            tone: "warn",
            reason: `${plan.committed} of ${plan.capacity} ${unit} committed; ${pluralize(plan.deferred.length, "item")} left out.`,
          }
        : {
            label: "Fits",
            tone: "good",
            reason: `${plan.committed} of ${plan.capacity} ${unit} committed; all ready work fits.`,
          };
  const sampled = plan.velocity.sprintsSampled;
  const notReady = [
    { label: "blocked", count: brief.notReady.blocked },
    { label: "already claimed", count: brief.notReady.claimed },
    { label: "in review", count: brief.notReady.inReview },
  ].filter((row) => row.count > 0);
  return {
    hasPlan,
    sprint: brief.sprint?.title,
    unit,
    verdict,
    capacity:
      sampled > 0
        ? `Capacity ${plan.capacity} ${unit}, the average of the last ${pluralize(sampled, "sprint")}`
        : `Capacity ${plan.capacity} ${unit}, with no sprint history to derive it from`,
    percent,
    committedLine: `${plan.committed} of ${plan.capacity} ${unit} committed`,
    carryOver: plan.carryOver.refs.map(refView),
    carryOverSize: plan.carryOver.size,
    proposed: plan.proposed.map(refView),
    leftOut: plan.deferred.map((ref) => ({
      ...refView(ref),
      reason: reasons.get(ref) ?? "Does not fit the remaining capacity.",
    })),
    overBy: plan.overcommit.by,
    notReadyLine: notReady.map((row) => `${row.count} ${row.label}`).join(", "),
    unestimated: brief.unestimated.map(refView),
  };
}

// ---------------------------------------------------------------- status update delta

export interface DeltaItemView {
  key: string;
  text: string;
  number?: number;
}

export interface DeltaSectionView {
  key: "slipped" | "newRisks" | "shipped" | "resolvedRisks";
  title: string;
  tone: Tone;
  items: DeltaItemView[];
  /** Items the brief counted but did not list. */
  more: number;
}

export interface StatusDeltaModel {
  since: string;
  /** "Status moved from On track to At risk" when it did. */
  statusChange?: string;
  quiet: boolean;
  summary: string;
  /** Trouble before good news; sections with nothing in them are left out. */
  sections: DeltaSectionView[];
}

/** The change since the last posted status update, as the PM would read it aloud. */
export function statusDeltaModel(delta: StatusDelta, now: Date): StatusDeltaModel {
  const sections: DeltaSectionView[] = [
    {
      key: "slipped",
      title: "Slipped",
      tone: "bad",
      items: delta.slipped.map((m) => ({
        key: m.title,
        text: `${m.title} was due ${m.dueOn.slice(0, 10)}, ${pluralize(m.daysOverdue, "day")} overdue`,
      })),
      more: 0,
    },
    {
      key: "newRisks",
      title: "New risks",
      tone: "warn",
      items: delta.newRisks.map((text) => ({ key: text, text })),
      more: 0,
    },
    {
      key: "shipped",
      title: "Shipped",
      tone: "good",
      items: delta.shipped.map((ref) => ({
        key: String(ref.number),
        text: ref.title,
        number: ref.number,
      })),
      more: Math.max(0, delta.shippedTotal - delta.shipped.length),
    },
    {
      key: "resolvedRisks",
      title: "Risks resolved",
      tone: "good",
      items: delta.resolvedRisks.map((text) => ({ key: text, text })),
      more: 0,
    },
  ];
  const shown = sections.filter((section) => section.items.length > 0);
  const status =
    delta.statusChange === undefined
      ? undefined
      : `Status moved from ${humanize(delta.statusChange.from)} to ${humanize(delta.statusChange.to)}`;
  const parts = [
    delta.slipped.length > 0 && `${delta.slipped.length} slipped`,
    delta.newRisks.length > 0 && pluralize(delta.newRisks.length, "new risk"),
    delta.shippedTotal > 0 && `${delta.shippedTotal} shipped`,
    delta.resolvedRisks.length > 0 &&
      pluralize(delta.resolvedRisks.length, "risk resolved", "risks resolved"),
  ].filter((part): part is string => part !== false);
  return {
    since: formatRelative(delta.since.postedAt, now),
    ...(status === undefined ? {} : { statusChange: status }),
    quiet: parts.length === 0 && status === undefined,
    summary: parts.length > 0 ? parts.join(", ") : "Nothing changed",
    sections: shown,
  };
}
