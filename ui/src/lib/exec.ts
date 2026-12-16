import type {
  BriefDecision,
  ExecSummaryBrief,
  ExecVerdict,
  ReleaseReadiness,
  TrendsBrief,
} from "../../../src/domain/briefs";
import type { Insight, InsightDecision } from "../../../src/domain/insights";
import type { Tone } from "./briefs";
import { clampPercent, formatDate, formatMinutes, formatRelative, formatTokens } from "./format";
import { type GateModel, gateModels } from "./pm";
import type { GoodWhen } from "./trend";

export const EXEC_VERDICT: Record<ExecVerdict, { label: string; tone: Tone; question: string }> = {
  on_track: { label: "On track", tone: "good", question: "The release is on course." },
  at_risk: { label: "At risk", tone: "warn", question: "The release may slip." },
  off_track: { label: "Off track", tone: "bad", question: "The release will not land as planned." },
  unknown: { label: "Unknown", tone: "neutral", question: "There is not enough data to judge." },
};

export interface SpendModel {
  /** 0..100 for the meter; `usedLabel` carries the true figure. */
  percent: number;
  usedLabel: string;
  tone: Tone;
  burn?: string;
  cost?: string;
  /** What the projected run-out means for the release, in a sentence. */
  exhaustion: { text: string; tone: Tone };
}

/**
 * The fleet's spend against its budget, and whether the money lasts until the milestone is due.
 * A projected run-out before the due date is the one spend fact an executive must see first.
 */
export function spendModel(
  spend: ExecSummaryBrief["spend"],
  milestone: ExecSummaryBrief["milestone"],
  now: Date
): SpendModel {
  const percent =
    spend.totalTokens > 0 ? clampPercent((spend.usedTokens / spend.totalTokens) * 100) : 100;
  const usedLabel =
    spend.totalTokens > 0
      ? `${formatTokens(spend.usedTokens)} of ${formatTokens(spend.totalTokens)} tokens, ${Math.round(percent)}%`
      : `${formatTokens(spend.usedTokens)} tokens, no budget set`;
  const tone: Tone =
    spend.runsOutBeforeDue === true || percent >= 90 ? "bad" : percent >= 75 ? "warn" : "good";

  let exhaustion: SpendModel["exhaustion"];
  if (spend.projectedExhaustionAt === undefined) {
    exhaustion = {
      text:
        spend.burnPerDay === undefined
          ? "Not enough spend history to project when the budget runs out."
          : "At the current burn the budget is not projected to run out.",
      tone: "neutral",
    };
  } else {
    const when = `${formatDate(spend.projectedExhaustionAt)} (${formatRelative(spend.projectedExhaustionAt, now)})`;
    if (spend.runsOutBeforeDue === true && milestone?.dueOn !== undefined) {
      exhaustion = {
        text: `At the current burn the budget runs out ${when}, before the milestone is due on ${formatDate(milestone.dueOn)}.`,
        tone: "bad",
      };
    } else if (spend.runsOutBeforeDue === false && milestone?.dueOn !== undefined) {
      exhaustion = {
        text: `At the current burn the budget runs out ${when}, after the milestone is due on ${formatDate(milestone.dueOn)}.`,
        tone: "good",
      };
    } else {
      exhaustion = {
        text: `At the current burn the budget runs out ${when}. No due date to compare it with.`,
        tone: "warn",
      };
    }
  }
  return {
    percent,
    usedLabel,
    tone,
    burn:
      spend.burnPerDay === undefined ? undefined : `${formatTokens(spend.burnPerDay)} tokens a day`,
    cost:
      spend.costPerClosedItem === undefined
        ? undefined
        : `${formatTokens(spend.costPerClosedItem)} tokens per closed item`,
    exhaustion,
  };
}

export interface MilestoneForecastModel {
  number: number;
  title: string;
  due: string;
  forecast: string;
  slip: { text: string; tone: Tone };
  /** Days the slip moved in the last 7 days; negative is an improvement. */
  slipDelta?: number;
}

/** The milestone the verdict is about: committed date, forecast date and how far apart they are. */
export function milestoneForecast(brief: ExecSummaryBrief): MilestoneForecastModel | undefined {
  const m = brief.milestone;
  if (m === undefined) return undefined;
  const slip: MilestoneForecastModel["slip"] =
    m.slipDays === undefined
      ? { text: "No forecast yet", tone: "neutral" }
      : m.slipDays > 0
        ? { text: `${m.slipDays} ${m.slipDays === 1 ? "day" : "days"} late`, tone: "bad" }
        : m.slipDays === 0
          ? { text: "On the due date", tone: "good" }
          : {
              text: `${-m.slipDays} ${m.slipDays === -1 ? "day" : "days"} early`,
              tone: "good",
            };
  return {
    number: m.number,
    title: m.title,
    due: m.dueOn === undefined ? "No due date" : formatDate(m.dueOn),
    forecast: m.forecastAt === undefined ? "Not forecast" : formatDate(m.forecastAt),
    slip,
    slipDelta: brief.trend?.slipDaysDelta7d,
  };
}

export interface TrendRowModel {
  key: string;
  label: string;
  values: number[];
  delta: number | undefined;
  goodWhen: GoodWhen;
  format: (value: number) => string;
  /** Latest value, formatted; undefined when the series has none. */
  latest?: string;
}

const perDay = (n: number) => `${Math.round(n * 10) / 10}/day`;
const hours = (n: number) => formatMinutes(n * 60);
const count = (n: number) => String(Math.round(n * 10) / 10);

/** The four trend lines an executive reads, each with its direction of good news. */
export function trendRows(trends: Pick<TrendsBrief, "series" | "deltas">): TrendRowModel[] {
  const defs: Array<{
    key: keyof TrendsBrief["deltas"];
    label: string;
    goodWhen: GoodWhen;
    format: (n: number) => string;
  }> = [
    { key: "throughput", label: "Throughput", goodWhen: "up", format: perDay },
    { key: "open", label: "Open items", goodWhen: "down", format: count },
    { key: "cycleP50Hours", label: "Cycle time (median)", goodWhen: "down", format: hours },
    { key: "tokensUsed", label: "Tokens used", goodWhen: "down", format: formatTokens },
  ];
  return defs.map((def) => {
    const values = trends.series.map((p) => p[def.key] ?? Number.NaN);
    const finite = values.filter(Number.isFinite);
    const last = finite[finite.length - 1];
    return {
      key: def.key,
      label: def.label,
      values,
      delta: trends.deltas[def.key],
      goodWhen: def.goodWhen,
      format: def.format,
      latest: last === undefined ? undefined : def.format(last),
    };
  });
}

export interface DecisionItem {
  decision: InsightDecision | BriefDecision;
  /** The insight that raised it, when it came from one. */
  insightId?: string;
}

function decideByMs(d: InsightDecision | BriefDecision): number {
  return d.decideBy === undefined ? Number.POSITIVE_INFINITY : Date.parse(d.decideBy);
}

/**
 * Every decision waiting on the reader, once. The brief's decisions and the ones insights carry
 * overlap; the same question is shown a single time. Soonest deadline first, undated last.
 */
export function collectDecisions(
  briefDecisions: readonly BriefDecision[],
  insights: readonly Insight[]
): DecisionItem[] {
  const seen = new Set<string>();
  const items: DecisionItem[] = [];
  const add = (decision: InsightDecision | BriefDecision, insightId?: string) => {
    const key = decision.question.trim().toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ decision, insightId });
  };
  for (const insight of insights)
    if (insight.decision !== undefined) add(insight.decision, insight.id);
  for (const decision of briefDecisions) add(decision);
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => decideByMs(a.item.decision) - decideByMs(b.item.decision) || a.index - b.index)
    .map(({ item }) => item);
}

export interface ReadinessVerdictModel {
  label: string;
  tone: Tone;
  /** One sentence an executive can repeat. */
  text: string;
}

/**
 * Ready, blocked or not established. An incomplete read with nothing blocking is "unconfirmed",
 * never "ready" and never "not ready": the empty blocker list proves nothing.
 */
export function readinessVerdict(
  readiness: Pick<ReleaseReadiness, "verdict" | "blocking">,
  snapshotComplete: boolean
): ReadinessVerdictModel {
  if (readiness.verdict === "ready") {
    return snapshotComplete
      ? { label: "Ready to release", tone: "good", text: "Every gate passes." }
      : {
          label: "Unconfirmed",
          tone: "neutral",
          text: "Nothing blocking was found, but the read was cut short.",
        };
  }
  if (readiness.verdict === "unknown") {
    return {
      label: "Unconfirmed",
      tone: "neutral",
      text: "Nothing blocking was found, but the read was incomplete, so readiness is not established.",
    };
  }
  const n = readiness.blocking.length;
  return {
    label: "Not ready",
    tone: "bad",
    text: `${n} ${n === 1 ? "blocker stands" : "blockers stand"} between the work and a release.`,
  };
}

export interface ExecGateRow {
  gate: GateModel["gate"];
  label: string;
  status: string;
  tone: Tone;
  /** Every blocker behind this gate, the ones listed and the ones counted in `more`. */
  count: number;
  /** The blocker to look at first (highest priority, oldest), when the gate has any. */
  worst?: GateModel["blockers"][number];
}

/** One row per release gate, failing first: its state, how many things hold it, and the worst one. */
export function execGateRows(gates: ReleaseReadiness["gates"]): ExecGateRow[] {
  return gateModels(gates ?? []).map((gate) => ({
    gate: gate.gate,
    label: gate.label,
    status: gate.status,
    tone: gate.tone,
    count: gate.blockers.length + gate.more,
    worst: gate.blockers[0],
  }));
}

/** The insights that carry no decision: the ones a decision panel above has not already shown. */
export function undecidedInsights<T extends Pick<Insight, "decision">>(
  insights: readonly T[]
): T[] {
  return insights.filter((insight) => insight.decision === undefined);
}
