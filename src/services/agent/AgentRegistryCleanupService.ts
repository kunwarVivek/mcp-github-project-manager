import type { Agent } from "../../domain/agent-orchestration-types";
import type { AgentStore } from "../../infrastructure/agent/AgentStore";
import { Logger } from "../../infrastructure/logger";
import {
  DEFAULT_STALE_AFTER_MINUTES,
  isAgentStale,
  isBudgetExhausted,
  lastSeenAt,
  staleThresholdMs,
} from "./AgentStaleness";

export type CleanupSkipReason =
  /** The agent still holds a task claim: reclaim it first, or the board keeps a ghost claim. */
  | "holds_claim"
  /** Removing it would let a re-registration start with a fresh budget. */
  | "budget_exhausted"
  /** A subagent that cleanup would cascade to holds a claim. */
  | "descendant_holds_claim"
  /** A subagent that cleanup would cascade to is budget-exhausted. */
  | "descendant_budget_exhausted"
  /** A subagent that cleanup would cascade to is still alive. */
  | "descendant_active";

export interface CleanupRemoved {
  id: string;
  name: string;
  role: string;
  lastSeen: string;
  /** Subagents removed together with this agent (same cascade as deregister). */
  removedDescendants: string[];
}

export interface CleanupSkipped {
  id: string;
  name: string;
  status: string;
  reason: CleanupSkipReason;
  detail: string;
}

export interface CleanupRegistryResult {
  dryRun: boolean;
  staleAfterMinutes: number;
  /** Registry records actually removed, descendants included; always 0 on a dry run. */
  cleaned: number;
  /** Registry records a real run would remove, descendants included. */
  wouldRemove: number;
  remaining: number;
  removed: CleanupRemoved[];
  skipped: CleanupSkipped[];
  failed: Array<{ id: string; error: string }>;
  summary: string;
}

/**
 * Removes dead agents from the registry. It never removes an agent that holds
 * a claim or that is budget-exhausted, and it removes subagents together with
 * their parent exactly as `deregister` does, so it can only ever delete a
 * whole subtree of stale, claim-free, in-budget agents.
 */
export class AgentRegistryCleanupService {
  constructor(
    private readonly store: Pick<AgentStore, "listAgents" | "getAgent" | "removeAgentCascade">
  ) {}

  async cleanup(
    options: { staleAfterMinutes?: number; dryRun?: boolean } = {}
  ): Promise<CleanupRegistryResult> {
    const staleAfterMinutes = options.staleAfterMinutes ?? DEFAULT_STALE_AFTER_MINUTES;
    const dryRun = options.dryRun === true;
    const staleMs = staleThresholdMs(staleAfterMinutes);
    const now = Date.now();

    const agents = await this.store.listAgents();
    const children = new Map<string, Agent[]>();
    for (const a of agents) {
      if (!a.parentAgentId) continue;
      const list = children.get(a.parentAgentId) ?? [];
      list.push(a);
      children.set(a.parentAgentId, list);
    }

    const stale = (a: Agent) => isAgentStale(a, now, staleMs);
    const ownBlocker = (a: Agent): CleanupSkipReason | undefined => {
      if (a.currentTaskId) return "holds_claim";
      if (isBudgetExhausted(a)) return "budget_exhausted";
      return undefined;
    };
    const subtree = (root: Agent): Agent[] => {
      const out: Agent[] = [];
      const seen = new Set<string>([root.id]);
      const queue = [root];
      while (queue.length > 0) {
        const current = queue.shift() as Agent;
        for (const child of children.get(current.id) ?? []) {
          if (seen.has(child.id)) continue;
          seen.add(child.id);
          out.push(child);
          queue.push(child);
        }
      }
      return out;
    };

    const skipped: CleanupSkipped[] = [];
    const removable = new Map<string, Agent[]>();
    for (const agent of agents.filter(stale)) {
      const own = ownBlocker(agent);
      if (own) {
        skipped.push({
          id: agent.id,
          name: agent.name,
          status: agent.status,
          reason: own,
          detail:
            own === "holds_claim"
              ? `holds task ${agent.currentTaskId}; run reclaim_stale first`
              : "budget exhausted; removing it would reset its budget on re-registration",
        });
        continue;
      }

      const descendants = subtree(agent);
      const blocking = descendants.find((d) => ownBlocker(d) || !stale(d));
      if (blocking) {
        const blocker = ownBlocker(blocking);
        const reason: CleanupSkipReason =
          blocker === "holds_claim"
            ? "descendant_holds_claim"
            : blocker === "budget_exhausted"
              ? "descendant_budget_exhausted"
              : "descendant_active";
        skipped.push({
          id: agent.id,
          name: agent.name,
          status: agent.status,
          reason,
          detail: `subagent ${blocking.id} would be removed with it and blocks removal (${reason})`,
        });
        continue;
      }
      removable.set(agent.id, descendants);
    }

    // A removable parent's cascade already takes its removable children.
    const topLevel = [...removable.keys()].filter((id) => {
      const parentId = agents.find((a) => a.id === id)?.parentAgentId;
      return !(parentId && removable.has(parentId));
    });

    const entry = (id: string): CleanupRemoved => {
      const agent = agents.find((a) => a.id === id) as Agent;
      return {
        id,
        name: agent.name,
        role: agent.role,
        lastSeen: lastSeenAt(agent),
        removedDescendants: (removable.get(id) ?? []).map((d) => d.id),
      };
    };

    const removed: CleanupRemoved[] = [];
    const failed: Array<{ id: string; error: string }> = [];
    let cleaned = 0;
    let wouldRemove = 0;
    for (const id of topLevel) {
      const planned = entry(id);
      wouldRemove += 1 + planned.removedDescendants.length;
      if (dryRun) {
        removed.push(planned);
        continue;
      }
      try {
        // The claim may have landed since the registry was listed.
        const fresh = await this.store.getAgent(id);
        if (!fresh) continue;
        if (fresh.currentTaskId) {
          skipped.push({
            id,
            name: fresh.name,
            status: fresh.status,
            reason: "holds_claim",
            detail: `claimed task ${fresh.currentTaskId} during cleanup; run reclaim_stale first`,
          });
          wouldRemove -= 1 + planned.removedDescendants.length;
          continue;
        }
        const count = await this.store.removeAgentCascade(id);
        cleaned += count;
        removed.push(planned);
      } catch (error) {
        Logger.getInstance().warn("cleanup_registry: failed to remove agent", {
          agentId: id,
          error,
        });
        failed.push({ id, error: error instanceof Error ? error.message : String(error) });
        wouldRemove -= 1 + planned.removedDescendants.length;
      }
    }

    const remaining = agents.length - (dryRun ? 0 : cleaned);
    const verb = dryRun ? "Would remove" : "Removed";
    const count = dryRun ? wouldRemove : cleaned;
    return {
      dryRun,
      staleAfterMinutes,
      cleaned,
      wouldRemove,
      remaining: dryRun ? agents.length : remaining,
      removed,
      skipped,
      failed,
      summary: `${verb} ${count} stale agent(s); skipped ${skipped.length} (claim or budget protected), ${failed.length} failed; ${dryRun ? agents.length : remaining} ${dryRun ? "registered" : "remaining"}`,
    };
  }
}
