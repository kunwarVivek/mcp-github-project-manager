import { isBudgetSpent, staleBulkNext } from "../../../domain/agent-health";
import {
  classifySnapshotAgent,
  classifySnapshotFleet,
} from "../../../domain/insights/fleet-health";
import type { ProjectSnapshot, SnapshotAgent } from "../../../domain/insights/snapshot";
import type { Insight } from "../../../domain/insights/types";
import { staleMinutesFor } from "../../../domain/policy";
import type { Detector } from "./policy";
import {
  buildInsight,
  clamp01,
  isAwaitingReview,
  issueRef,
  issueSubject,
  minutesSince,
  projectSubject,
  ratio,
  round,
  taskIssueNumber,
  toolCall,
  topBy,
} from "./support";

/**
 * Agents silent past their role's stale limit, by the one health rule the attention brief and
 * swarm status share (so the counts agree): ONE insight for the whole fleet, naming the agent
 * when there is one and counting them when there are many, with the bulk calls that clear them.
 */
export const detectAgentStale: Detector = (snapshot, policy, now) => {
  if (snapshot.platform.registryError) return [];
  const stale = classifySnapshotFleet(snapshot, policy.stale, now)
    .agents.filter((a) => a.health.state === "stale")
    .sort(
      (a, b) =>
        Number(b.health.holdsClaim) - Number(a.health.holdsClaim) ||
        (b.health.silentMinutes ?? Number.POSITIVE_INFINITY) -
          (a.health.silentMinutes ?? Number.POSITIVE_INFINITY) ||
        a.agent.id.localeCompare(b.agent.id)
    );
  const lead = stale[0];
  if (lead === undefined) return [];

  const holders = stale.filter((a) => a.health.holdsClaim);
  const longest = Math.max(...stale.map((a) => a.health.silentMinutes ?? 0));
  const neverHeard = stale.some((a) => a.health.silentMinutes === undefined);
  const limit = Math.max(...stale.map((a) => a.health.staleLimitMinutes));
  const overBy = neverHeard ? limit * 3 : longest - lead.health.staleLimitMinutes;
  const task = taskIssueNumber(lead.agent.currentTaskId);
  const classified = stale.map((a) => ({ id: a.agent.id, health: a.health }));
  const headline =
    stale.length === 1
      ? lead.health.silentMinutes === undefined
        ? `Agent ${lead.agent.name} never heartbeated${task ? ` on #${task}` : ""}`
        : `Agent ${lead.agent.name} silent for ${lead.health.silentMinutes}m${task ? ` on #${task}` : ""}`
      : `${stale.length} agents silent past their stale limit${neverHeard ? "" : ` (longest ${longest}m)`}`;
  const next = staleBulkNext(classified);
  if (holders.length > 0) {
    next.push(
      toolCall(
        "agent_manage",
        {
          action: "reclaim_stale",
          // Without ids the sweep judges every agent by its role's limit: the same set.
          ...(stale.length === 1 ? { agentIds: [lead.agent.id] } : {}),
        },
        "write",
        "Reclaim the stale claims so the work returns to the pool"
      )
    );
  }
  return [
    buildInsight(
      {
        type: "agent_stale",
        subject: projectSubject(snapshot),
        impact: holders.length > 0 ? 0.8 : 0.5,
        urgency: 0.5 + 0.5 * ratio(overBy, limit * 3),
        confidence: 0.9,
        headline,
        evidence: [
          { metric: "stale_agents", value: stale.length },
          {
            metric: "longest_silent_minutes",
            value: neverHeard ? "never" : longest,
            threshold: limit,
          },
          { metric: "holding_claims", value: holders.length },
        ],
        related: stale
          .slice(0, 3)
          .map((a) => ({ kind: "agent" as const, ref: a.agent.id, title: a.agent.name })),
        agentIds: stale.map((a) => a.agent.id),
        roles: ["orchestrator", "em"],
        next,
      },
      policy,
      now
    ),
  ];
};

/** A live agent holds a claim past the threshold yet nothing (no PR) shows for it. */
export const detectClaimWithoutProgress: Detector = (snapshot, policy, now) => {
  const t = policy.thresholds;
  const agentsById = new Map(snapshot.agents.map((a) => [a.id, a]));
  const candidates = snapshot.items
    .filter((i) => i.state === "open" && i.claimedBy !== undefined && i.claimedAt !== undefined)
    .filter((i) => !isAwaitingReview(i))
    .filter((i) => minutesSince(i.claimedAt as string, now) > t.claimWithoutProgressMinutes)
    .filter(
      (i) =>
        !snapshot.pullRequests.some(
          (pr) => pr.state !== "closed" && pr.linkedIssueNumbers.includes(i.number)
        )
    )
    .filter((i) => {
      // A silent agent is `agent_stale`'s finding, not this one.
      const agent = agentsById.get(i.claimedBy as string);
      if (agent !== undefined)
        return classifySnapshotAgent(agent, snapshot, policy.stale, now).state !== "stale";
      return (
        i.heartbeat !== undefined &&
        minutesSince(i.heartbeat, now) <= staleMinutesFor(policy.stale, undefined)
      );
    })
    .map((item) => ({ item, ageMinutes: minutesSince(item.claimedAt as string, now) }));

  return topBy(candidates, (c) => c.ageMinutes, t.maxInsightsPerType).map(
    ({ item, ageMinutes }) => {
      const agentId = item.claimedBy as string;
      return buildInsight(
        {
          type: "claim_without_progress",
          subject: issueSubject(item),
          impact: 0.5,
          urgency:
            0.4 +
            0.6 *
              ratio(ageMinutes - t.claimWithoutProgressMinutes, t.claimWithoutProgressMinutes * 3),
          confidence: 0.7,
          headline: `${agentId} claimed #${item.number} ${Math.round(ageMinutes / 60)}h ago; no PR yet`,
          evidence: [
            {
              metric: "claim_age_minutes",
              value: round(ageMinutes, 0),
              threshold: t.claimWithoutProgressMinutes,
            },
            { metric: "linked_pull_requests", value: 0 },
          ],
          roles: ["orchestrator", "em"],
          next: [
            toolCall(
              "agent_work",
              { action: "check_work_status", taskId: String(item.number) },
              "read",
              "Check what the agent has produced so far"
            ),
            toolCall(
              "agent_work",
              {
                action: "release_task",
                agentId,
                taskId: String(item.number),
                reason: "No progress after the claim threshold",
              },
              "write",
              "Release the claim so another agent can take it"
            ),
          ],
        },
        policy,
        now
      );
    }
  );
};

/** One budget per budget owner (subagents draw on their root), however many agents share it. */
function budgetOwners(snapshot: ProjectSnapshot): SnapshotAgent[] {
  const seen = new Map<string, SnapshotAgent>();
  for (const agent of snapshot.agents) {
    if (!agent.budget || agent.budget.total <= 0) continue;
    const key = agent.budget.ownerId ?? agent.id;
    if (!seen.has(key)) seen.set(key, agent);
  }
  return [...seen.entries()].map(([key, agent]) => ({ ...agent, id: key }));
}

/** Every agent that draws on the budget `ownerId` owns (the owner and its subagents). */
function agentsOnBudget(snapshot: ProjectSnapshot, ownerId: string): string[] {
  return snapshot.agents
    .filter((a) => a.id === ownerId || a.budget?.ownerId === ownerId)
    .map((a) => a.id);
}

/** Whether any of these agents holds an open item that belongs to a milestone (release-bound work). */
function holdsMilestoneWork(snapshot: ProjectSnapshot, agentIds: readonly string[]): boolean {
  return snapshot.items.some(
    (i) =>
      i.state === "open" &&
      i.milestoneNumber !== undefined &&
      i.claimedBy !== undefined &&
      agentIds.includes(i.claimedBy)
  );
}

/** Budget close to its limit (at its own warning fraction) but not yet exhausted. */
export const detectBudgetBurnRisk: Detector = (snapshot, policy, now) => {
  const out: Insight[] = [];
  for (const agent of budgetOwners(snapshot)) {
    const budget = agent.budget;
    if (!budget) continue;
    const warn = budget.warningFraction ?? policy.thresholds.budgetWarnFraction;
    const used = budget.used / budget.total;
    if (
      used < warn ||
      isBudgetSpent({
        usedTokens: budget.used,
        totalTokens: budget.total,
        hardStop: budget.hardStop,
      })
    )
      continue;
    out.push(
      buildInsight(
        {
          type: "budget_burn_risk",
          subject: { kind: "agent", ref: agent.id },
          impact: 0.6,
          urgency: 0.5 + 0.5 * ratio(used - warn, 1 - warn),
          confidence: 0.9,
          headline: `Agent ${agent.id} has used ${Math.round(used * 100)}% of its token budget`,
          agentIds: agentsOnBudget(snapshot, agent.id),
          evidence: [
            { metric: "used_fraction", value: round(used), threshold: warn },
            { metric: "tokens_used", value: budget.used, threshold: budget.total },
          ],
          roles: ["worker", "orchestrator", "em"],
          // A worker cannot raise a budget and has no agent_manage; its own state shows what is left.
          nextByRole: {
            worker: [
              toolCall(
                "agent_work",
                { action: "get_my_state", agentId: agent.id },
                "read",
                "See how much of your token budget is left and wrap up or hand off before it runs out"
              ),
            ],
          },
          next: [
            toolCall(
              "agent_manage",
              { action: "get_budget", agentId: agent.id },
              "read",
              "Check budget and recent spend"
            ),
            toolCall(
              "agent_manage",
              {
                action: "set_budget",
                agentId: agent.id,
                totalTokens: Math.ceil(budget.total * 1.5),
              },
              "write",
              "Raise the budget by 50% if the work justifies it"
            ),
          ],
        },
        policy,
        now
      )
    );
  }
  return out;
};

/** Budget fully spent: the agent (and its subagents) can no longer work. */
export const detectBudgetExhausted: Detector = (snapshot, policy, now) => {
  const out: Insight[] = [];
  for (const agent of budgetOwners(snapshot)) {
    const budget = agent.budget;
    if (
      !budget ||
      !isBudgetSpent({
        usedTokens: budget.used,
        totalTokens: budget.total,
        hardStop: budget.hardStop,
      })
    ) {
      continue;
    }
    const drawing = agentsOnBudget(snapshot, agent.id);
    out.push(
      buildInsight(
        {
          type: "budget_exhausted",
          subject: { kind: "agent", ref: agent.id },
          impact: 1,
          urgency: 1,
          confidence: 0.95,
          headline: `Agent ${agent.id} has exhausted its token budget`,
          agentIds: drawing,
          evidence: [
            { metric: "tokens_used", value: budget.used, threshold: budget.total },
            {
              metric: "used_fraction",
              value: round(clamp01(budget.used / budget.total)),
              threshold: 1,
            },
          ],
          // Release-bound work stalling on an empty budget is the exec's burn question too.
          roles: holdsMilestoneWork(snapshot, drawing)
            ? ["orchestrator", "em", "pm", "exec"]
            : ["orchestrator", "em", "pm"],
          // The exec preset has no agent_manage: the spend against the release is in exec_summary.
          nextByRole: {
            exec: [
              toolCall(
                "analytics",
                { action: "exec_summary", projectId: snapshot.meta.projectId },
                "read",
                "See what the fleet spends against the release and when the budget runs out"
              ),
            ],
          },
          next: [
            toolCall(
              "agent_manage",
              { action: "get_budget", agentId: agent.id },
              "read",
              "Check budget and who drew on it"
            ),
            toolCall(
              "agent_manage",
              {
                action: "set_budget",
                agentId: agent.id,
                totalTokens: Math.ceil(budget.total * 1.5),
              },
              "write",
              "Raise the budget so blocked work can resume"
            ),
          ],
        },
        policy,
        now
      )
    );
  }
  return out;
};

/** An agent reported itself blocked. */
export const detectAgentBlocked: Detector = (snapshot, policy, now) => {
  if (snapshot.platform.registryError) return [];
  const t = policy.thresholds;
  const out: Insight[] = [];
  for (const { agent } of classifySnapshotFleet(snapshot, policy.stale, now).agents.filter(
    (a) => a.health.state === "blocked"
  )) {
    const task = taskIssueNumber(agent.currentTaskId);
    const minutes = agent.lastHeartbeat ? Math.max(0, minutesSince(agent.lastHeartbeat, now)) : 0;
    const next =
      task === undefined
        ? [
            toolCall(
              "agent_manage",
              { action: "get_activity", staleAfterMinutes: policy.stale.defaultMinutes },
              "read",
              "See what the blocked agent was doing"
            ),
          ]
        : [
            toolCall(
              "manage_issues",
              { action: "get", issueId: String(task) },
              "read",
              "Read the claimed issue and its comments to find what the agent is blocked on"
            ),
            toolCall(
              "manage_issues",
              {
                action: "list_dependencies",
                issueId: String(task),
                dependencyDirection: "blocked_by",
              },
              "read",
              "Check for open blockers on the claimed issue"
            ),
          ];
    out.push(
      buildInsight(
        {
          type: "agent_blocked",
          subject: { kind: "agent", ref: agent.id, title: agent.name },
          impact: 0.6,
          urgency: 0.5 + 0.5 * ratio(minutes, t.agentBlockedFullUrgencyMinutes),
          confidence: 0.85,
          headline: `Agent ${agent.name} is blocked${task ? ` on ${issueRef(task)}` : ""}`,
          evidence: [
            { metric: "status", value: "blocked" },
            {
              metric: "blocked_for_minutes",
              value: round(minutes, 0),
              threshold: t.agentBlockedFullUrgencyMinutes,
            },
          ],
          roles: ["orchestrator", "em", "pm"],
          next,
        },
        policy,
        now
      )
    );
  }
  return out;
};
