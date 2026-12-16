import type { RebalanceResult, SmartAssignResult } from "../agent/AgentAssignmentService";
import type { AssignmentPreviewSource } from "./types";

/** The two planners of `AgentAssignmentService` the preview drives (always with `dryRun: true`). */
export interface AssignmentPlanner {
  smartAssign(options: {
    projectId: string;
    agentIds?: string[];
    dryRun: true;
  }): Promise<Pick<SmartAssignResult, "assignments">>;
  rebalance(options: {
    projectId: string;
    agentIds?: string[];
    dryRun: true;
  }): Promise<Pick<RebalanceResult, "reclaimedTasks" | "assignments">>;
}

/**
 * Read-only view of who would get which work and which stale claims a rebalance would move.
 * Both planners are called with `dryRun: true` only; this adapter has no way to write.
 */
export function createAssignmentPreview(planner: AssignmentPlanner): AssignmentPreviewSource {
  return {
    async preview(projectId, opts) {
      const scope = { projectId, ...(opts?.agentIds ? { agentIds: opts.agentIds } : {}) };
      const [assign, rebalance] = await Promise.all([
        planner.smartAssign({ ...scope, dryRun: true }),
        planner.rebalance({ ...scope, dryRun: true }),
      ]);
      const reassigned = new Map(rebalance.assignments.map((a) => [a.issueNumber, a]));
      return {
        proposals: assign.assignments.map((a) => ({
          agentId: a.agentId,
          issueNumber: a.issueNumber,
          score: a.matchScore,
          reason: a.reason,
        })),
        rebalance: rebalance.reclaimedTasks.flatMap((claim) => {
          const issueNumber = Number(claim.taskId);
          if (!Number.isInteger(issueNumber) || issueNumber <= 0) return [];
          const next = reassigned.get(issueNumber);
          return [
            {
              fromAgentId: claim.agentId,
              ...(next !== undefined ? { toAgentId: next.agentId } : {}),
              issueNumber,
              reason:
                next !== undefined
                  ? `Stale claim${claim.heartbeatAgeMinutes === undefined ? "" : ` (no heartbeat for ${claim.heartbeatAgeMinutes} min)`}; ${next.reason}`
                  : `Stale claim${claim.heartbeatAgeMinutes === undefined ? "" : ` (no heartbeat for ${claim.heartbeatAgeMinutes} min)`}; no idle agent matches it yet.`,
            },
          ];
        }),
      };
    },
  };
}
