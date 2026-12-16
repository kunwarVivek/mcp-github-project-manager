import type { AgentHealthState } from "../../../src/domain/agent-health";
import type { WorkProduct } from "../../../src/domain/agent-orchestration-types";
import type { FleetBudgetOwner } from "../../../src/domain/briefs";
import type {
  DashboardAgentActivity,
  DashboardAgentDetail,
} from "../../../src/domain/dashboard/api";
import type { Tone } from "./briefs";
import {
  clampPercent,
  formatMinutes,
  formatRelative,
  formatTokens,
  humanize,
  pluralize,
} from "./format";
import { HEALTH_VIEW } from "./health";

export interface AgentVerdict {
  state: AgentHealthState;
  label: string;
  tone: Tone;
  /** One sentence that says why the verdict is what it is. */
  reason: string;
}

/**
 * The agent's one health word. The scorecard carries the server's own classification when a
 * project is known; otherwise the same precedence is applied to the state document
 * (spent budget, away, silent past the limit, self-reported blocked, holding work, idle).
 */
export function agentVerdict(detail: DashboardAgentDetail): AgentVerdict {
  const { agent, budget, heartbeat, task } = detail;
  const state: AgentHealthState =
    detail.scorecard?.health ??
    (budget?.isExhausted
      ? "exhausted"
      : agent.status === "offline"
        ? "offline"
        : heartbeat.isStale
          ? "stale"
          : agent.status === "blocked"
            ? "blocked"
            : task !== null
              ? "working"
              : "idle");
  const view = HEALTH_VIEW[state];
  return { state, label: view.label, tone: view.tone, reason: reasonFor(state, detail) };
}

function reasonFor(state: AgentHealthState, detail: DashboardAgentDetail): string {
  const { budget, heartbeat, task, reworkFeedback } = detail;
  switch (state) {
    case "exhausted":
      return budget === null
        ? "The budget is spent."
        : `All ${formatTokens(budget.totalTokens)} tokens are used; it cannot continue until the budget is raised or reset.`;
    case "stale":
      return heartbeat.ageMinutes === undefined
        ? "It has never reported in."
        : `Silent for ${formatMinutes(heartbeat.ageMinutes)}; the limit is ${formatMinutes(heartbeat.staleAfterMinutes)}.`;
    case "blocked":
      return reworkFeedback !== undefined
        ? "Blocked: its last submission was sent back for rework."
        : "It reported itself blocked.";
    case "working":
      return task === null ? "Working." : `Working on #${task.issueNumber}, ${task.title}.`;
    case "idle":
      return "Holds no task and is available for work.";
    case "offline":
      return "Marked away on purpose; it is not counted as stale.";
  }
}

export interface ReviewWaitModel {
  /** "Waiting 31 h against a 24 h review SLA". */
  label: string;
  overSla: boolean;
  tone: Tone;
  /** 0..100 of the SLA used, for the meter; the label carries the true figure. */
  percent: number;
}

/** How long the held task has waited for review against the SLA; absent when nothing awaits review. */
export function reviewWait(review: DashboardAgentDetail["review"]): ReviewWaitModel | undefined {
  if (review === undefined) return undefined;
  const sla = formatMinutes(review.slaMinutes);
  if (review.waitingMinutes === undefined) {
    return {
      label: `Waiting for review; the SLA is ${sla}, the submission time is unknown`,
      overSla: review.overSla,
      tone: review.overSla ? "bad" : "neutral",
      percent: 0,
    };
  }
  return {
    label: `Waiting ${formatMinutes(review.waitingMinutes)} against a ${sla} review SLA${review.overSla ? ", over the limit" : ""}`,
    overSla: review.overSla,
    tone: review.overSla
      ? "bad"
      : review.waitingMinutes >= review.slaMinutes * 0.75
        ? "warn"
        : "good",
    percent: clampPercent((review.waitingMinutes / review.slaMinutes) * 100),
  };
}

export interface AgentBudgetModel {
  percent: number;
  tone: Tone;
  /** "16.4k of 20k tokens used (82%)". */
  usage: string;
  remaining: string;
  /** "Runs out in 3 h", or why there is no projection. */
  projection: string;
  projectionTone: Tone;
  /** Tokens that were measured by the server vs only reported by the agent. */
  provenance?: string;
}

export function agentBudget(
  budget: DashboardAgentDetail["budget"],
  owner: FleetBudgetOwner | undefined,
  now: Date
): AgentBudgetModel | undefined {
  if (budget === null) return undefined;
  const tone: Tone = budget.isExhausted ? "bad" : budget.isWarning ? "warn" : "good";
  let projection = "No projection yet: the burn rate is not measurable.";
  let projectionTone: Tone = "neutral";
  if (budget.isExhausted) {
    projection = "Already out of budget.";
    projectionTone = "bad";
  } else if (owner?.projectedExhaustionAt !== undefined) {
    projection = `At the current burn rate it runs out ${formatRelative(owner.projectedExhaustionAt, now)}.`;
    projectionTone =
      Date.parse(owner.projectedExhaustionAt) - now.getTime() < 86_400_000 ? "warn" : "neutral";
  } else if (owner !== undefined) {
    projection = "At the current burn rate it does not run out in the measured window.";
  }
  return {
    percent: clampPercent(budget.usagePercent),
    tone,
    usage: `${formatTokens(budget.usedTokens)} of ${formatTokens(budget.totalTokens)} tokens used (${Math.round(budget.usagePercent)}%)`,
    remaining: `${formatTokens(Math.max(0, budget.remainingTokens))} left`,
    projection,
    projectionTone,
    provenance:
      budget.reportedTokens > 0
        ? `${formatTokens(budget.meteredTokens)} metered by the server, ${formatTokens(budget.reportedTokens)} self-reported`
        : undefined,
  };
}

export interface Fact {
  label: string;
  value: string;
  hint?: string;
}

const percent = (fraction: number): string => `${Math.round(fraction * 100)}%`;

/** The scorecard as labelled figures; a measure the window cannot support is left out, not zeroed. */
export function scorecardFacts(scorecard: DashboardAgentDetail["scorecard"]): Fact[] {
  if (scorecard === undefined) return [];
  const facts: Fact[] = [
    { label: "Closed", value: String(scorecard.closed) },
    { label: "Merged PRs", value: String(scorecard.mergedPrs) },
  ];
  if (scorecard.firstPassRate !== undefined) {
    facts.push({
      label: "First-pass approval",
      value: percent(scorecard.firstPassRate),
      hint: "Reviewed submissions approved the first time",
    });
  }
  facts.push({ label: "Rework", value: pluralize(scorecard.reworkCount, "return") });
  facts.push({ label: "Tokens used", value: formatTokens(scorecard.tokensUsed) });
  if (scorecard.costPerMergedPr !== undefined) {
    facts.push({ label: "Tokens per merged PR", value: formatTokens(scorecard.costPerMergedPr) });
  }
  if (scorecard.cycleTimeP50Hours !== undefined) {
    facts.push({
      label: "Cycle time (median)",
      value: formatMinutes(scorecard.cycleTimeP50Hours * 60),
    });
  }
  return facts;
}

export interface ActivityEntry {
  id: string;
  at: string;
  title: string;
  detail?: string;
  tone: Tone;
}

const MAX_FEEDBACK = 160;

function clip(text: string): string {
  return text.length > MAX_FEEDBACK ? `${text.slice(0, MAX_FEEDBACK - 1)}\u2026` : text;
}

/** Work products this agent submitted, as activity entries; `submittedAt` is when the agent handed in. */
export function submissionEntries(
  products: readonly WorkProduct[],
  agentId?: string
): ActivityEntry[] {
  return products
    .filter((p) => agentId === undefined || p.agentId === agentId)
    .map((p) => ({
      id: `wp:${p.id}`,
      at: p.submittedAt,
      title: p.prNumber === undefined ? "Submitted work" : `Submitted work with PR #${p.prNumber}`,
      detail: clip(p.summary),
      tone: "neutral" as const,
    }));
}

const FEED_TITLE: Record<string, string> = {
  "agent.heartbeat": "Heartbeat",
  "agent.deregistered": "Deregistered",
};

function feedEntry(item: DashboardAgentActivity["items"][number]): ActivityEntry {
  if (item.kind === "mutation.completed") {
    return {
      id: `feed:${item.id}`,
      at: item.time,
      title: `Ran ${item.tool ?? "a tool"}${item.action === undefined ? "" : `.${item.action}`}`,
      detail: item.target,
      tone: "neutral",
    };
  }
  return {
    id: `feed:${item.id}`,
    at: item.time,
    title: FEED_TITLE[item.kind] ?? humanize(item.kind.replace(/^agent\./, "")),
    detail:
      item.progress === undefined
        ? item.target
        : `Reported ${Math.round(item.progress)}% progress${item.target === undefined ? "" : ` on ${item.target}`}`,
    tone: item.kind === "agent.deregistered" ? "warn" : "good",
  };
}

/**
 * What the agent has done lately, newest first: the event feed (heartbeats, tool calls), plus
 * the state the feed does not carry (a rework request, the held task's review submission). Without
 * a feed the last heartbeat from the state stands in.
 */
export function agentActivity(
  detail: DashboardAgentDetail,
  feed: DashboardAgentActivity["items"]
): ActivityEntry[] {
  const entries: ActivityEntry[] = feed.map(feedEntry);
  if (
    !feed.some((i) => i.kind === "agent.heartbeat") &&
    detail.heartbeat.lastHeartbeat !== undefined
  ) {
    entries.push({
      id: "heartbeat",
      at: detail.heartbeat.lastHeartbeat,
      title: detail.heartbeat.isStale ? "Last heartbeat (now stale)" : "Last heartbeat",
      tone: detail.heartbeat.isStale ? "warn" : "good",
    });
  }
  if (detail.reworkFeedback !== undefined) {
    entries.push({
      id: "rework",
      at: detail.reworkFeedback.rejectedAt,
      title: "Work sent back for rework",
      detail: clip(detail.reworkFeedback.body),
      tone: "bad",
    });
  }
  if (detail.review?.submittedAt !== undefined) {
    entries.push({
      id: "review",
      at: detail.review.submittedAt,
      title: "Submitted for review",
      tone: "neutral",
    });
  }
  return entries
    .filter((e) => !Number.isNaN(Date.parse(e.at)))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
