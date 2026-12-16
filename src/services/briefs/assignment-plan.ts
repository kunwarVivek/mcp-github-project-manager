import { type AssignmentPlanBrief, buildAssignmentPlan, type IssueRef } from "../../domain/briefs";
import type { NextAction } from "../../domain/contract/actions";
import type { ProjectSnapshot } from "../../domain/insights/snapshot";
import { countOf } from "../../domain/text";
import { snapshotCaveats } from "./helpers";
import { envelope } from "./shared";
import type { BriefDeps } from "./types";

/** Dry-run assignment source (K1): an adapter over smart_assign and rebalance_workload previews. */
export interface AssignmentPreviewSource {
  preview(
    projectId: string,
    opts?: { agentIds?: string[] }
  ): Promise<{
    proposals: Array<{ agentId: string; issueNumber: number; score: number; reason: string }>;
    rebalance: Array<{
      fromAgentId: string;
      toAgentId?: string;
      issueNumber: number;
      reason: string;
    }>;
  }>;
}

export type AssignmentPlanDeps = BriefDeps & { assignment?: AssignmentPreviewSource };

function refResolver(snapshot: ProjectSnapshot): (number: number) => IssueRef {
  const byNumber = new Map(snapshot.items.map((i) => [i.number, i]));
  const { owner, repo } = snapshot.meta.repo;
  return (number) => {
    const item = byNumber.get(number);
    return {
      number,
      title: item?.title ?? `Issue #${number}`,
      url: item?.url ?? `https://github.com/${owner}/${repo}/issues/${number}`,
    };
  };
}

/**
 * What the orchestrator would do now: who takes which ready task, and which claims move.
 * Read-only; the calls that apply it are in `nextActions`.
 */
export async function assignmentPlanBrief(
  deps: AssignmentPlanDeps,
  projectId: string,
  opts: { agentIds?: string[] } = {}
): Promise<AssignmentPlanBrief> {
  const snapshot = await deps.snapshots.take(projectId);
  const now = deps.clock();
  const caveats = snapshotCaveats(snapshot);
  if (deps.assignment === undefined) {
    caveats.push("No assignment source is configured, so no plan can be proposed.");
    return { ...envelope(snapshot, now, caveats, []), proposals: [], rebalance: [] };
  }
  const agentIds =
    opts.agentIds !== undefined && opts.agentIds.length > 0 ? opts.agentIds : undefined;
  const preview = await deps.assignment.preview(projectId, agentIds ? { agentIds } : undefined);
  const ref = refResolver(snapshot);
  const plan = buildAssignmentPlan({
    proposals: preview.proposals.map((p) => ({
      agentId: p.agentId,
      issue: ref(p.issueNumber),
      score: p.score,
      reason: p.reason,
    })),
    rebalance: preview.rebalance.map((r) => ({
      fromAgentId: r.fromAgentId,
      ...(r.toAgentId === undefined ? {} : { toAgentId: r.toAgentId }),
      issue: ref(r.issueNumber),
      reason: r.reason,
    })),
  });
  if (plan.proposals.length < preview.proposals.length) {
    caveats.push(
      `${countOf(preview.proposals.length - plan.proposals.length, "lower-scored proposal")} dropped: an agent or an issue appears in one proposal only.`
    );
  }
  if (plan.proposals.length === 0 && plan.rebalance.length === 0) {
    caveats.push("Nothing to assign or rebalance right now.");
  }

  const scope = { projectId, ...(agentIds ? { agentIds } : {}) };
  const nextActions: NextAction[] = [];
  if (plan.proposals.length > 0) {
    nextActions.push({
      tool: "agent_manage",
      args: { action: "smart_assign", ...scope },
      effect: "write",
      reason: `Claim ${countOf(plan.proposals.length, "task")} for the proposed agents (preview with dryRun: true first).`,
    });
  }
  if (plan.rebalance.length > 0) {
    nextActions.push({
      tool: "agent_manage",
      args: { action: "rebalance_workload", ...scope },
      effect: "write",
      reason: `Reclaim stale claims and reassign ${countOf(plan.rebalance.length, "task")} (preview with dryRun: true first).`,
    });
  }
  return { ...envelope(snapshot, now, caveats, nextActions), ...plan };
}
