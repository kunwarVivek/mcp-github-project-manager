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
  ratio,
  round,
  taskIssueNumber,
  toolCall,
  topBy,
} from "./support";

/** Most recent of the registry heartbeat and the claimed item's own heartbeat field. */
function lastBeat(agent: SnapshotAgent, snapshot: ProjectSnapshot): string | undefined {
  const task = taskIssueNumber(agent.currentTaskId);
  const itemBeat =
    task === undefined ? undefined : snapshot.items.find((i) => i.number === task)?.heartbeat;
  const beats = [agent.lastHeartbeat, itemBeat].filter((b): b is string => b !== undefined);
  return beats.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}

const ACTIVE_STATUSES = new Set(["working", "blocked"]);

/** Agents that are supposed to be working but stopped heartbeating past their role's threshold. */
export const detectAgentStale: Detector = (snapshot, policy, now) => {
  if (snapshot.platform.registryError) return [];
  const out: Insight[] = [];
  for (const agent of snapshot.agents) {
    if (!ACTIVE_STATUSES.has(agent.status)) continue;
    const thresholdMinutes = staleMinutesFor(policy.stale, agent.role);
    const beat = lastBeat(agent, snapshot);
    const silentMinutes = beat === undefined ? undefined : minutesSince(beat, now);
    if (silentMinutes !== undefined && silentMinutes <= thresholdMinutes) continue;

    const overBy =
      silentMinutes === undefined ? thresholdMinutes * 3 : silentMinutes - thresholdMinutes;
    const task = taskIssueNumber(agent.currentTaskId);
    out.push(
      buildInsight(
        {
          type: "agent_stale",
          subject: { kind: "agent", ref: agent.id, title: agent.name },
          impact: agent.currentTaskId ? 0.8 : 0.5,
          urgency: 0.5 + 0.5 * ratio(overBy, thresholdMinutes * 3),
          confidence: 0.9,
          headline:
            silentMinutes === undefined
              ? `Agent ${agent.name} never heartbeated${task ? ` on #${task}` : ""}`
              : `Agent ${agent.name} silent for ${Math.round(silentMinutes)}m${task ? ` on #${task}` : ""}`,
          evidence: [
            {
              metric: "minutes_since_heartbeat",
              value: silentMinutes === undefined ? "never" : round(silentMinutes, 0),
              threshold: thresholdMinutes,
            },
            ...(agent.currentTaskId ? [{ metric: "task", value: agent.currentTaskId }] : []),
          ],
          roles: ["orchestrator", "em"],
          next: [
            toolCall(
              "agent_manage",
              {
                action: "reclaim_stale",
                agentIds: [agent.id],
                staleAfterMinutes: thresholdMinutes,
                dryRun: true,
              },
              "read",
              "Preview which stale claims would be reclaimed (dry run)"
            ),
            toolCall(
              "agent_manage",
              {
                action: "reclaim_stale",
                agentIds: [agent.id],
                staleAfterMinutes: thresholdMinutes,
              },
              "write",
              "Reclaim the stale claims so the work returns to the pool"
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
      const beat = i.heartbeat ?? agent?.lastHeartbeat;
      return (
        beat !== undefined && minutesSince(beat, now) <= staleMinutesFor(policy.stale, agent?.role)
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

/** Budget close to its limit (at its own warning fraction) but not yet exhausted. */
export const detectBudgetBurnRisk: Detector = (snapshot, policy, now) => {
  const out: Insight[] = [];
  for (const agent of budgetOwners(snapshot)) {
    const budget = agent.budget;
    if (!budget) continue;
    const warn = budget.warningFraction ?? policy.thresholds.budgetWarnFraction;
    const used = budget.used / budget.total;
    if (used < warn || used >= 1) continue;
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
          roles: ["orchestrator", "em", "worker"],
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
    if (!budget || budget.used < budget.total) continue;
    out.push(
      buildInsight(
        {
          type: "budget_exhausted",
          subject: { kind: "agent", ref: agent.id },
          impact: 1,
          urgency: 1,
          confidence: 0.95,
          headline: `Agent ${agent.id} has exhausted its token budget`,
          evidence: [
            { metric: "tokens_used", value: budget.used, threshold: budget.total },
            {
              metric: "used_fraction",
              value: round(clamp01(budget.used / budget.total)),
              threshold: 1,
            },
          ],
          roles: ["orchestrator", "em", "pm"],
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
  for (const agent of snapshot.agents) {
    if (agent.status !== "blocked") continue;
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
              "agent_work",
              { action: "get_task_context", taskId: String(task) },
              "read",
              "Read the task context to find what the agent is blocked on"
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
