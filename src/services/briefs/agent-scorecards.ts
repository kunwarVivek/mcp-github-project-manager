import {
  type AgentScorecard,
  type AgentScorecardsBrief,
  buildAgentScorecards,
  costPerMergedPr,
  cycleTimePercentiles,
  ratio,
} from "../../domain/briefs";
import { orderedSeries } from "../../domain/history";
import { classifySnapshotAgent } from "../../domain/insights/fleet-health";
import type { SnapshotItem } from "../../domain/insights/snapshot";
import { countOf, plural } from "../../domain/text";
import { isInReview, MS_PER_DAY, snapshotCaveats } from "./helpers";
import { envelope } from "./shared";
import type { HistoryDeps } from "./trends";
import type { BriefDeps } from "./types";

const DEFAULT_DAYS = 14;

/**
 * One row per agent over the last `days`: what it closed, merged and cost. Everything comes
 * from the project snapshot (claims on items, PRs that link them, rejection counts, budget
 * counters); a gap in that data is named in `caveats`, never filled in.
 */
export async function agentScorecardsBrief(
  deps: BriefDeps & HistoryDeps,
  projectId: string,
  opts: { days?: number } = {}
): Promise<AgentScorecardsBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const policy = await deps.stalePolicy();
  const days = opts.days ?? (deps.windowDays > 0 ? deps.windowDays : DEFAULT_DAYS);
  const from = new Date(now.getTime() - days * MS_PER_DAY);
  const inWindow = (iso: string | undefined) =>
    iso !== undefined && Date.parse(iso) >= from.getTime() && Date.parse(iso) <= now.getTime();

  const caveats = snapshotCaveats(snapshot);

  // Items attributed by their claim; a closed item that lost its claim cannot be attributed.
  const closedInWindow = snapshot.items.filter((i) => i.state === "closed" && inWindow(i.closedAt));
  const unattributed = closedInWindow.filter((i) => i.claimedBy === undefined).length;
  if (unattributed > 0) {
    caveats.push(
      `${countOf(unattributed, "item")} closed in the window ${plural(unattributed, "carries", "carry")} no claim and ${plural(unattributed, "is", "are")} not attributed to any agent.`
    );
  }
  const byAgent = new Map<string, SnapshotItem[]>();
  for (const item of snapshot.items) {
    if (item.claimedBy === undefined) continue;
    byAgent.set(item.claimedBy, [...(byAgent.get(item.claimedBy) ?? []), item]);
  }

  // Tokens: window spend from history when a baseline exists, else the lifetime counter.
  let baseline: Map<string, number> | undefined;
  let baselineDay: string | undefined;
  if (deps.history !== undefined) {
    const first = orderedSeries(await deps.history.series(projectId, days))[0];
    if (first !== undefined) {
      baseline = new Map(first.budgets.map((b) => [b.ownerId, b.usedTokens]));
      baselineDay = first.day;
    }
  }
  const lifetimeTokens: string[] = [];
  const sharedBudget: string[] = [];

  const agents: AgentScorecard[] = snapshot.agents.map((agent) => {
    // Handing work over for review clears the claim: the registry's current task still names the submitter.
    const awaiting = snapshot.items.filter(
      (i) => i.claimedBy === undefined && agent.currentTaskId === String(i.number)
    );
    const items = [...(byAgent.get(agent.id) ?? []), ...awaiting];
    const closed = items.filter((i) => i.state === "closed" && inWindow(i.closedAt));
    const closedNumbers = new Set(items.map((i) => i.number));
    const mergedPrs = snapshot.pullRequests.filter(
      (pr) =>
        pr.state === "merged" &&
        inWindow(pr.updatedAt) &&
        pr.linkedIssueNumbers.some((n) => closedNumbers.has(n))
    ).length;

    // Reviewed = closed in the window, or still open but already bounced at least once.
    const reviewed = items.filter(
      (i) => (i.state === "closed" && inWindow(i.closedAt)) || i.rejectionCount > 0
    );
    const firstPass = reviewed.filter((i) => i.state === "closed" && i.rejectionCount === 0).length;
    const reworkCount = reviewed.reduce((n, i) => n + i.rejectionCount, 0);
    // Every rejection follows a submission; work that is closed or waiting for a verdict has one more.
    const submissions = items
      .filter((i) => reviewed.includes(i) || isInReview(i))
      .reduce((n, i) => n + i.rejectionCount + (i.state === "closed" || isInReview(i) ? 1 : 0), 0);
    const reworkRate = ratio(reworkCount, submissions);
    const cyclesToApprove = ratio(
      closed.reduce((n, i) => n + i.rejectionCount + 1, 0),
      closed.length
    );
    const approximate = items.some(
      (i) => (reviewed.includes(i) || isInReview(i)) && i.rejectionsPartial === true
    );

    let tokensUsed = 0;
    const budget = agent.budget;
    if (budget !== undefined) {
      if (budget.ownerId !== undefined && budget.ownerId !== agent.id) {
        sharedBudget.push(agent.id);
      } else {
        const start = baseline?.get(agent.id);
        if (start !== undefined && budget.used >= start) {
          tokensUsed = budget.used - start;
        } else {
          tokensUsed = budget.used;
          lifetimeTokens.push(agent.id);
        }
      }
    }

    const cycle = cycleTimePercentiles(closed, "claimed");
    const health = classifySnapshotAgent(agent, snapshot, policy, now).state;
    const firstPassRate = ratio(firstPass, reviewed.length);
    const cost = costPerMergedPr(tokensUsed, mergedPrs);
    return {
      agentId: agent.id,
      name: agent.name,
      role: agent.role ?? "unassigned",
      health,
      closed: closed.length,
      mergedPrs,
      ...(firstPassRate === undefined ? {} : { firstPassRate }),
      reworkCount,
      ...(reworkRate === undefined ? {} : { reworkRate }),
      ...(cyclesToApprove === undefined ? {} : { meanCyclesToApprove: cyclesToApprove }),
      approximate,
      tokensUsed,
      ...(cost === undefined ? {} : { costPerMergedPr: cost }),
      ...(cycle.p50Hours === undefined ? {} : { cycleTimeP50Hours: cycle.p50Hours }),
    };
  });

  if (snapshot.agents.length === 0 && snapshot.platform.registryError === undefined) {
    caveats.push("No agents are registered.");
  }
  if (baselineDay !== undefined) {
    caveats.push(`Tokens are spend since ${baselineDay}, the first recorded day in the window.`);
  }
  if (lifetimeTokens.length > 0) {
    caveats.push(
      `Tokens for ${lifetimeTokens.join(", ")} are lifetime counters: no history baseline covers the window.`
    );
  }
  if (sharedBudget.length > 0) {
    caveats.push(
      `${sharedBudget.join(", ")} draw${sharedBudget.length === 1 ? "s" : ""} on an owner's budget; their spend is counted under the owner, so their tokensUsed is 0.`
    );
  }
  caveats.push(
    "Merged PRs are PRs linking an item the agent claimed, merged state, last updated within the window. Rework counts every rejection on in-review work; a row marked approximate also counts work whose thread was only read in part (10 most recent comments), a lower bound."
  );

  return {
    ...envelope(snapshot, now, caveats, []),
    ...buildAgentScorecards(agents, {
      from: from.toISOString(),
      to: now.toISOString(),
      days,
    }),
  };
}
