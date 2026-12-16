import type { AgentHealthState } from "../../../src/domain/agent-health";
import type {
  AgentScorecard,
  BottlenecksBrief,
  CapacityBrief,
  EtaPace,
  InflightEtasBrief,
  IssueRef,
  PolicyActualRow,
  PolicyUnit,
  PolicyVsActualBrief,
} from "../../../src/domain/briefs";
import type { Tone } from "./briefs";
import {
  clampPercent,
  formatMinutes,
  formatRelative,
  formatTokens,
  humanize,
  pluralize,
} from "./format";
import { HEALTH_ORDER, HEALTH_VIEW } from "./health";

// ---------------------------------------------------------------- team health verdict

export type TeamVerdict = "act" | "watch" | "healthy";

export const TEAM_VERDICT: Record<TeamVerdict, { label: string; tone: Tone }> = {
  act: { label: "Needs action", tone: "bad" },
  watch: { label: "Watch", tone: "warn" },
  healthy: { label: "Healthy", tone: "good" },
};

export interface TeamHealthInput {
  /** Agents by verdict (`swarm.fleet`); undefined when the registry could not be read. */
  fleet?: Record<AgentHealthState, number>;
  capacityGaps: number;
  /** Forecast insights the EM sees (single points of failure, stale-soon agents). */
  preventive: number;
  worstStage?: { status: string; p85Hours: number };
  reworkRate?: number;
}

export interface TeamHealth {
  verdict: TeamVerdict;
  headline: string;
  reasons: string[];
}

const REWORK_WATCH = 0.25;

/**
 * One verdict for the team, with the reasons that set it. Agents that cannot work (out of budget,
 * stale, blocked) make it "act"; a capacity gap, a forecast, or a high rework rate make it
 * "watch". With no registry read the verdict is "watch": an unreadable fleet is not a healthy one.
 */
export function teamHealth(input: TeamHealthInput): TeamHealth {
  const reasons: string[] = [];
  let act = false;
  let watch = false;
  const { fleet } = input;
  if (fleet === undefined) {
    watch = true;
    reasons.push("The agent registry could not be read, so fleet health is unknown.");
  } else {
    const stuck = fleet.exhausted + fleet.stale + fleet.blocked;
    if (stuck > 0) {
      act = true;
      const parts = (["exhausted", "stale", "blocked"] as const)
        .filter((state) => fleet[state] > 0)
        .map((state) => `${fleet[state]} ${HEALTH_VIEW[state].label.toLowerCase()}`);
      reasons.push(
        `${stuck === 1 ? "1 agent cannot work" : `${stuck} agents cannot work`}: ${parts.join(", ")}.`
      );
    }
  }
  if (input.capacityGaps > 0) {
    watch = true;
    reasons.push(
      `${input.capacityGaps} capacity ${input.capacityGaps === 1 ? "gap" : "gaps"} between ready work and idle agents.`
    );
  }
  if (input.preventive > 0) {
    watch = true;
    reasons.push(
      `${input.preventive} ${input.preventive === 1 ? "forecast warns" : "forecasts warn"} of trouble before it lands.`
    );
  }
  if (input.reworkRate !== undefined && input.reworkRate >= REWORK_WATCH) {
    watch = true;
    reasons.push(`${Math.round(input.reworkRate * 100)}% of items went back a stage.`);
  }
  if (input.worstStage !== undefined && input.worstStage.p85Hours >= 48) {
    watch = true;
    reasons.push(
      `Work waits longest in ${humanize(input.worstStage.status).toLowerCase()}: 85% leaves within ${formatMinutes(input.worstStage.p85Hours * 60)}.`
    );
  }
  const verdict: TeamVerdict = act ? "act" : watch ? "watch" : "healthy";
  return {
    verdict,
    headline:
      verdict === "healthy"
        ? "The team is healthy: no agent is stuck and no forecast warns of trouble."
        : verdict === "act"
          ? "Agents are stuck and work is waiting on you."
          : "The team is working; a few things need watching.",
    reasons: reasons.slice(0, 4),
  };
}

// ---------------------------------------------------------------- capacity

const PRIORITY_NAMES = ["critical", "high", "medium", "low"];

/** Lower is more urgent: critical/high/medium/low, then p0..p9, then anything else. */
export function priorityRank(priority: string): number {
  const p = priority.trim().toLowerCase();
  const named = PRIORITY_NAMES.indexOf(p);
  if (named >= 0) return named;
  const m = /^p(\d)$/.exec(p);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

export type CapacityBalance = "short" | "surplus" | "balanced" | "idle";

export interface CapacityModel {
  ready: number;
  points?: number;
  idle: number;
  balance: CapacityBalance;
  /** The badge word: the balance, unless gaps or unassignable work say it is not as matched as it looks. */
  label: string;
  summary: string;
  tone: Tone;
  demand: Array<{ priority: string; readyCount: number; points?: number; labels: string[] }>;
  supply: Array<{ role: string; idleAgents: number; agentIds: string[]; capabilities: string[] }>;
  gaps: string[];
  unassignable: IssueRef[];
}

/** Demand against supply: how much ready work, how many idle agents, and which side is short. */
export function capacityModel(
  brief: Pick<CapacityBrief, "demand" | "supply" | "gaps" | "unassignable">
): CapacityModel {
  const ready = brief.demand.reduce((n, d) => n + d.readyCount, 0);
  const withPoints = brief.demand.filter((d) => d.points !== undefined);
  const points =
    withPoints.length === 0 ? undefined : withPoints.reduce((n, d) => n + (d.points ?? 0), 0);
  const idle = brief.supply.reduce((n, s) => n + s.idleAgents, 0);
  const balance: CapacityBalance =
    ready === 0 && idle === 0
      ? "idle"
      : ready > 0 && idle === 0
        ? "short"
        : ready === 0
          ? "surplus"
          : "balanced";
  const summary = {
    short: `${ready} ready ${ready === 1 ? "item" : "items"} and no idle agent to take them.`,
    surplus: `${idle} idle ${idle === 1 ? "agent" : "agents"} and no ready work.`,
    balanced: `${ready} ready ${ready === 1 ? "item" : "items"} for ${idle} idle ${idle === 1 ? "agent" : "agents"}.`,
    idle: "No ready work and no idle agents.",
  }[balance];
  const tone: Tone =
    balance === "short" || brief.unassignable.length > 0
      ? "bad"
      : balance === "surplus" || brief.gaps.length > 0
        ? "warn"
        : "good";
  const label =
    balance === "short"
      ? "Short of agents"
      : balance === "surplus"
        ? "Spare agents"
        : balance === "idle"
          ? "Idle"
          : tone === "good"
            ? "Matched"
            : "Gaps in coverage";
  return {
    ready,
    points,
    idle,
    balance,
    label,
    summary,
    tone,
    demand: [...brief.demand].sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority)),
    supply: [...brief.supply].sort(
      (a, b) => b.idleAgents - a.idleAgents || a.role.localeCompare(b.role)
    ),
    gaps: brief.gaps,
    unassignable: brief.unassignable,
  };
}

// ---------------------------------------------------------------- scorecards

export interface ScorecardRowModel {
  agentId: string;
  name: string;
  role: string;
  health: { label: string; tone: Tone };
  closed: number;
  mergedPrs: number;
  firstPass?: string;
  reworkCount: number;
  tokens: string;
  costPerPr?: string;
  cycle?: string;
  /** Words, never colour alone: why this agent is worth a look. */
  flags: string[];
}

const LOW_FIRST_PASS = 0.6;
const HEALTH_RANK = new Map(HEALTH_ORDER.map((state, index) => [state, index]));

function flagsOf(card: AgentScorecard): string[] {
  const flags: string[] = [];
  if (card.health === "exhausted" || card.health === "stale" || card.health === "blocked") {
    flags.push(HEALTH_VIEW[card.health].label);
  }
  if (card.firstPassRate !== undefined && card.firstPassRate < LOW_FIRST_PASS)
    flags.push("Low first-pass rate");
  if (card.reworkCount >= 3) flags.push("High rework");
  return flags;
}

/**
 * Agents worth a look first: cannot-work states, then lowest first-pass rate, then most rework;
 * the rest by output. Every row says in words why it was flagged.
 */
export function scorecardRows(cards: readonly AgentScorecard[]): ScorecardRowModel[] {
  return cards
    .map((card, index) => ({ card, index }))
    .sort((a, b) => {
      const flagged = Number(flagsOf(b.card).length > 0) - Number(flagsOf(a.card).length > 0);
      return (
        flagged ||
        (HEALTH_RANK.get(a.card.health) ?? 99) - (HEALTH_RANK.get(b.card.health) ?? 99) ||
        (a.card.firstPassRate ?? 2) - (b.card.firstPassRate ?? 2) ||
        b.card.reworkCount - a.card.reworkCount ||
        a.index - b.index
      );
    })
    .map(({ card }) => ({
      agentId: card.agentId,
      name: card.name,
      role: card.role,
      health: HEALTH_VIEW[card.health],
      closed: card.closed,
      mergedPrs: card.mergedPrs,
      firstPass:
        card.firstPassRate === undefined ? undefined : `${Math.round(card.firstPassRate * 100)}%`,
      reworkCount: card.reworkCount,
      tokens: formatTokens(card.tokensUsed),
      costPerPr:
        card.costPerMergedPr === undefined
          ? undefined
          : `${formatTokens(card.costPerMergedPr)} tokens`,
      cycle:
        card.cycleTimeP50Hours === undefined
          ? undefined
          : formatMinutes(card.cycleTimeP50Hours * 60),
      flags: flagsOf(card),
    }));
}

// ---------------------------------------------------------------- bottlenecks

export interface StageRowModel {
  status: string;
  label: string;
  count: number;
  p50: string;
  p85: string;
  /** p85 as a share of the slowest stage's p85, 0..100, for the bar. */
  percent: number;
  worst: boolean;
}

export interface BottleneckModel {
  stages: StageRowModel[];
  rework?: { percent: number; tone: Tone };
}

/** Stages by how long work waits in them, slowest (85th percentile) first; the worst is named. */
export function bottleneckModel(
  brief: Pick<BottlenecksBrief, "stages" | "worstStage" | "reworkRate">
): BottleneckModel {
  const sorted = [...brief.stages].sort(
    (a, b) => b.p85Hours - a.p85Hours || b.p50Hours - a.p50Hours
  );
  const max = sorted[0]?.p85Hours ?? 0;
  return {
    stages: sorted.map((stage) => ({
      status: stage.status,
      label: humanize(stage.status),
      count: stage.count,
      p50: formatMinutes(stage.p50Hours * 60),
      p85: formatMinutes(stage.p85Hours * 60),
      percent: max === 0 ? 0 : clampPercent((stage.p85Hours / max) * 100),
      worst: brief.worstStage?.status === stage.status,
    })),
    rework:
      brief.reworkRate === undefined
        ? undefined
        : {
            percent: Math.round(brief.reworkRate * 100),
            tone: brief.reworkRate >= REWORK_WATCH ? "warn" : "good",
          },
  };
}

// ---------------------------------------------------------------- ETAs

const PACE_VIEW: Record<EtaPace, { label: string; tone: Tone; note: string; rank: number }> = {
  past_slow_tail: {
    label: "Past the slow tail",
    tone: "bad",
    note: "Running longer than 85% of recent work did: no honest date.",
    rank: 0,
  },
  past_typical: {
    label: "Past typical",
    tone: "warn",
    note: "Longer than the typical item; expected inside the slow tail.",
    rank: 1,
  },
  on_pace: { label: "On pace", tone: "good", note: "Inside the typical time.", rank: 2 },
  blocked: {
    label: "Blocked",
    tone: "neutral",
    note: "Waiting on something else; the clock is not the problem.",
    rank: 3,
  },
  unknown: {
    label: "No basis",
    tone: "neutral",
    note: "Too little closed work to judge against.",
    rank: 4,
  },
};

export interface EtaRowView {
  number: number;
  title: string;
  owner?: string;
  spent: string;
  expected?: string;
  slowTail?: string;
}

export interface EtaGroupView {
  pace: EtaPace;
  title: string;
  tone: Tone;
  note: string;
  items: EtaRowView[];
}

export interface AgentEtaView {
  agentId: string;
  items: number;
  /** Items past the typical time. */
  running: string;
  finish?: string;
}

export interface EtaModel {
  verdict: { label: string; tone: Tone; reason: string };
  /** What the dates stand on, in words; absent when there is no basis. */
  basis?: string;
  groups: EtaGroupView[];
  agents: AgentEtaView[];
  /** In-flight items the brief counted but did not list. */
  more: number;
}

/** In-flight work grouped by pace, the worst first, each item with its expected finish. */
export function etaModel(brief: InflightEtasBrief, now: Date): EtaModel {
  const counts = (pace: EtaPace) => brief.items.filter((i) => i.pace === pace).length;
  const tail = counts("past_slow_tail");
  const typical = counts("past_typical");
  const verdict: EtaModel["verdict"] =
    brief.total === 0
      ? { label: "Nothing in flight", tone: "neutral", reason: "No agent holds work right now." }
      : brief.basis === undefined
        ? {
            label: "No estimate yet",
            tone: "neutral",
            reason: `${pluralize(brief.total, "item")} in flight, but too little closed work to estimate from.`,
          }
        : tail > 0
          ? {
              label: "Running long",
              tone: "bad",
              reason: `${pluralize(tail, "item")} past the slow tail of recent cycle times.`,
            }
          : typical > 0
            ? {
                label: "Watch",
                tone: "warn",
                reason: `${pluralize(typical, "item")} past the typical cycle time.`,
              }
            : {
                label: "On pace",
                tone: "good",
                reason: "Everything in flight is inside the typical cycle time.",
              };
  const groups = (Object.keys(PACE_VIEW) as EtaPace[])
    .sort((a, b) => PACE_VIEW[a].rank - PACE_VIEW[b].rank)
    .map((pace) => ({
      pace,
      title: PACE_VIEW[pace].label,
      tone: PACE_VIEW[pace].tone,
      note: PACE_VIEW[pace].note,
      items: brief.items
        .filter((i) => i.pace === pace)
        .map((i) => ({
          number: i.task.number,
          title: i.task.title,
          owner: i.task.owner,
          spent: formatMinutes(i.spentHours * 60),
          expected: i.expectedAt === undefined ? undefined : formatRelative(i.expectedAt, now),
          slowTail: i.slowTailAt === undefined ? undefined : formatRelative(i.slowTailAt, now),
        })),
    }))
    .filter((group) => group.items.length > 0);
  return {
    verdict,
    basis:
      brief.basis === undefined
        ? undefined
        : `Based on ${pluralize(brief.basis.sampleSize, "item")} closed in ${pluralize(brief.basis.windowDays, "day")}: typical ${formatMinutes(brief.basis.p50Hours * 60)}, slow tail ${formatMinutes(brief.basis.p85Hours * 60)}.`,
    groups,
    agents: brief.agents.map((a) => ({
      agentId: a.agentId,
      items: a.items,
      running: a.pastTypical === 0 ? "None past typical" : `${a.pastTypical} past typical`,
      finish:
        a.firstDoneAt === undefined || a.allDoneAt === undefined
          ? undefined
          : a.firstDoneAt === a.allDoneAt
            ? `Done ${formatRelative(a.firstDoneAt, now)}`
            : `First done ${formatRelative(a.firstDoneAt, now)}, all done ${formatRelative(a.allDoneAt, now)}`,
    })),
    more: Math.max(0, brief.total - brief.items.length),
  };
}

// ---------------------------------------------------------------- policy vs actual

const UNIT_FORMAT: Record<PolicyUnit, (n: number) => string> = {
  items: (n) => pluralize(n, "item"),
  minutes: (n) => formatMinutes(n),
  hours: (n) => formatMinutes(n * 60),
  days: (n) => pluralize(n, "day"),
  rejections: (n) => pluralize(n, "rejection"),
};

interface PolicyStatusView {
  label: string;
  tone: Tone;
  rank: number;
}

const POLICY_STATUS: Record<PolicyActualRow["status"], PolicyStatusView> = {
  breached: { label: "Breached", tone: "bad", rank: 0 },
  within: { label: "Within the limit", tone: "good", rank: 1 },
  idle: { label: "Nothing to measure", tone: "neutral", rank: 2 },
};

export interface PolicyRowView {
  key: string;
  label: string;
  limit: string;
  actual: string;
  status: string;
  tone: Tone;
  /** The team changed this limit from its default. */
  overridden: boolean;
  breaches: number;
  offenders: Array<{ subject: string; value: string; number?: number }>;
}

export interface PolicyActualModel {
  verdict: { label: string; tone: Tone; reason: string };
  rows: PolicyRowView[];
}

/** The team's limits against what is measured, breached first; a limit nothing measures is not "within". */
export function policyActualModel(brief: PolicyVsActualBrief): PolicyActualModel {
  const breached = brief.rows.filter((r) => r.status === "breached").length;
  const measured = brief.rows.filter((r) => r.status !== "idle").length;
  const verdict: PolicyActualModel["verdict"] =
    breached > 0
      ? {
          label: "Limits breached",
          tone: "bad",
          reason: `${breached} of ${pluralize(brief.rows.length, "limit")} breached right now.`,
        }
      : measured === 0
        ? {
            label: "Nothing measured",
            tone: "neutral",
            reason: "No work or agent exists to measure the limits against.",
          }
        : { label: "Within limits", tone: "good", reason: "Every measured limit holds." };
  return {
    verdict,
    rows: brief.rows
      .map((row, index) => ({ row, index }))
      .sort(
        (a, b) =>
          POLICY_STATUS[a.row.status].rank - POLICY_STATUS[b.row.status].rank || a.index - b.index
      )
      .map(({ row }) => {
        const fmt = UNIT_FORMAT[row.unit];
        return {
          key: row.key,
          label: row.label,
          limit: fmt(row.limit),
          actual: row.actual === undefined ? "Nothing to measure" : fmt(row.actual),
          status: POLICY_STATUS[row.status].label,
          tone: POLICY_STATUS[row.status].tone,
          overridden: row.overridden,
          breaches: row.breaches,
          offenders: row.offenders.map((o) => ({
            subject: o.subject,
            value: fmt(o.value),
            number: o.ref?.number,
          })),
        };
      }),
  };
}
