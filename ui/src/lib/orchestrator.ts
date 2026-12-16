import type {
  AssignmentPlanBrief,
  CriticalPathBrief,
  SwarmAttention,
} from "../../../src/domain/briefs";
import type { Insight } from "../../../src/domain/insights";
import type { Tone } from "./briefs";
import { formatEvidence, type ToolCallModel, toolCallModel } from "./digest";
import { formatMinutes, pluralize } from "./format";
import { breachView, splitPreventive } from "./preventive";

// ---------------------------------------------------------------- verdict

export type DispatchVerdict = "act" | "watch" | "clear";

export const DISPATCH_VERDICT: Record<DispatchVerdict, { label: string; tone: Tone }> = {
  act: { label: "Act now", tone: "bad" },
  watch: { label: "Watch", tone: "warn" },
  clear: { label: "Clear", tone: "good" },
};

export interface DispatchInput {
  /** Claims forecast to fail, with the soonest one's hours left (undefined when it has no date). */
  claimsAtRisk: number;
  soonestHoursLeft?: number;
  stale: number;
  proposals: number;
  unclaimedReady: number;
  /** The registry could not be read. */
  unknownFleet?: boolean;
}

export interface Dispatch {
  verdict: DispatchVerdict;
  headline: string;
  reasons: string[];
}

/**
 * What the orchestrator must do right now. A claim about to fail within the hour or an agent that
 * is already stale is "act"; work waiting for an agent, or a forecast further out, is "watch".
 */
export function dispatchVerdict(input: DispatchInput): Dispatch {
  const reasons: string[] = [];
  const imminent =
    input.claimsAtRisk > 0 && input.soonestHoursLeft !== undefined && input.soonestHoursLeft <= 1;
  if (input.unknownFleet)
    reasons.push("The agent registry could not be read, so the fleet is unknown.");
  if (input.stale > 0)
    reasons.push(`${pluralize(input.stale, "agent")} stale: reclaim their claims.`);
  if (input.claimsAtRisk > 0) {
    reasons.push(
      `${pluralize(input.claimsAtRisk, "claim")} forecast to fail${imminent ? ", the first within the hour" : ""}.`
    );
  }
  if (input.proposals > 0) {
    reasons.push(
      `${pluralize(input.proposals, "assignment")} proposed for ${input.unclaimedReady} ready ${input.unclaimedReady === 1 ? "item" : "items"}.`
    );
  } else if (input.unclaimedReady > 0) {
    reasons.push(
      `${input.unclaimedReady} ready ${input.unclaimedReady === 1 ? "item" : "items"} and no assignment to propose.`
    );
  }
  const verdict: DispatchVerdict =
    imminent || input.stale > 0 ? "act" : reasons.length > 0 ? "watch" : "clear";
  return {
    verdict,
    headline:
      verdict === "clear"
        ? "Nothing needs dispatching: every claim is healthy and no ready work is waiting."
        : verdict === "act"
          ? "Claims are failing or about to: reclaim and reassign first."
          : "Work is waiting for an agent, or a claim is forecast to fail.",
    reasons: reasons.slice(0, 4),
  };
}

// ---------------------------------------------------------------- claims at risk

export interface ForecastRowModel {
  /** The insight itself, for ack/snooze and the detail link. */
  insight: Insight;
  id: string;
  type: string;
  headline: string;
  severity: Insight["severity"];
  breach: string;
  imminent: boolean;
  hoursLeft?: number;
  agentIds: string[];
  subject: { ref: string; url?: string };
  evidence: string[];
  calls: ToolCallModel[];
}

/** Forecast insights as rows, soonest breach first. `types` narrows which forecasts a panel shows. */
export function forecastRows(
  insights: readonly Insight[],
  now: Date,
  types?: readonly string[]
): ForecastRowModel[] {
  const { preventive } = splitPreventive(insights);
  return preventive
    .filter((i) => types === undefined || types.includes(i.type))
    .map((i) => {
      const breach = breachView(i, now);
      return {
        insight: i,
        id: i.id,
        type: i.type,
        headline: i.headline,
        severity: i.severity,
        breach: breach.text,
        imminent: breach.imminent,
        hoursLeft: breach.hoursLeft,
        agentIds: i.agentIds ?? [],
        subject: {
          ref: i.subject.title ? `${i.subject.ref} ${i.subject.title}` : i.subject.ref,
          url: i.subject.url,
        },
        evidence: i.evidence.map(formatEvidence),
        calls: i.next.map(toolCallModel),
      };
    });
}

// ---------------------------------------------------------------- stale / reclaim

export interface StaleModel {
  count: number;
  summary: string;
  agents: Array<{ agentId: string; detail: string; since?: string }>;
  /** The bulk reclaim calls the brief recommends (a preview first). */
  calls: ToolCallModel[];
}

/** Stale agents and the bulk calls that reclaim their claims; undefined when none is stale. */
export function staleModel(
  swarm: Pick<SwarmAttention, "groups" | "attention">
): StaleModel | undefined {
  const group = swarm.groups.find((g) => g.reason === "stale");
  const rows = swarm.attention.items.filter((r) => r.reason === "stale");
  if (group === undefined && rows.length === 0) return undefined;
  return {
    count: group?.count ?? rows.length,
    summary: group?.summary ?? `${pluralize(rows.length, "agent")} stale.`,
    agents: rows.map((r) => ({
      agentId: r.agentId,
      detail: r.detail ?? "Stale",
      since: r.sinceMinutes === undefined ? undefined : formatMinutes(r.sinceMinutes),
    })),
    calls: (group?.next ?? rows.flatMap((r) => r.next ?? [])).map(toolCallModel),
  };
}

// ---------------------------------------------------------------- assignment plan

export interface ProposalRowModel {
  kind: "assign";
  agentId: string;
  issue: { number: number; title: string };
  score: string;
  reason: string;
}

export interface RebalanceRowModel {
  kind: "move";
  fromAgentId: string;
  toAgentId?: string;
  issue: { number: number; title: string };
  reason: string;
}

export type PlanRow = ProposalRowModel | RebalanceRowModel;

export interface AssignmentModel {
  proposals: ProposalRowModel[];
  rebalance: RebalanceRowModel[];
  /** Moves nobody can take yet: say so rather than propose a move to nowhere. */
  unplaced: number;
  calls: ToolCallModel[];
}

/** Best match first. A rebalance with no target agent is listed after those that have one. */
export function assignmentModel(
  brief: Pick<AssignmentPlanBrief, "proposals" | "rebalance" | "nextActions">
): AssignmentModel {
  const proposals = [...brief.proposals]
    .sort((a, b) => b.score - a.score)
    .map(
      (p): ProposalRowModel => ({
        kind: "assign",
        agentId: p.agentId,
        issue: { number: p.issue.number, title: p.issue.title },
        score: String(Math.round(p.score * 100) / 100),
        reason: p.reason,
      })
    );
  const rebalance = brief.rebalance
    .map((r, index) => ({ r, index }))
    .sort(
      (a, b) =>
        Number(a.r.toAgentId === undefined) - Number(b.r.toAgentId === undefined) ||
        a.index - b.index
    )
    .map(
      ({ r }): RebalanceRowModel => ({
        kind: "move",
        fromAgentId: r.fromAgentId,
        toAgentId: r.toAgentId,
        issue: { number: r.issue.number, title: r.issue.title },
        reason: r.reason,
      })
    );
  return {
    proposals,
    rebalance,
    unplaced: rebalance.filter((r) => r.toAgentId === undefined).length,
    calls: brief.nextActions.map(toolCallModel),
  };
}

// ---------------------------------------------------------------- critical path

export interface CriticalPathModel {
  steps: Array<{ position: number; number: number; title: string }>;
  total: string;
  slack?: { text: string; tone: Tone };
  cycles: number;
  unestimated: number;
}

export function criticalPathModel(
  brief: Pick<
    CriticalPathBrief,
    "path" | "totalEstimate" | "unit" | "slackDays" | "cycles" | "unestimated"
  >
): CriticalPathModel {
  const slack = brief.slackDays;
  return {
    steps: brief.path.map((ref, index) => ({
      position: index + 1,
      number: ref.number,
      title: ref.title,
    })),
    total: `${Math.round(brief.totalEstimate * 10) / 10} ${brief.unit}`,
    slack:
      slack === undefined
        ? undefined
        : slack < 0
          ? { text: `${pluralize(-slack, "day")} behind`, tone: "bad" }
          : slack <= 2
            ? { text: `${pluralize(slack, "day")} of slack`, tone: "warn" }
            : { text: `${pluralize(slack, "day")} of slack`, tone: "good" },
    cycles: brief.cycles.length,
    unestimated: brief.unestimated.length,
  };
}
