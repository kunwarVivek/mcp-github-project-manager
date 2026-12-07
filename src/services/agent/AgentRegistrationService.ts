import {
  type Agent,
  type AgentRole,
  type AgentRuntime,
  MAX_AGENT_CHILDREN,
  MAX_AGENT_HIERARCHY_DEPTH,
} from "../../domain/agent-orchestration-types";
import { AgentDeregisteredEvent, AgentRegisteredEvent } from "../../domain/events/AgentEvents";
import { domainEventBus } from "../../domain/events/DomainEventBus";
import { countOf } from "../../domain/text";
import type { AgentStore } from "../../infrastructure/agent/AgentStore";
import { currentPrincipal } from "../../infrastructure/mcp/caller-context";
import { isBudgetExhausted } from "./AgentStaleness";

/** Why a registration or deregistration was refused. */
export type RegistrationRefusalCode =
  | "PARENT_NOT_FOUND"
  | "HIERARCHY_TOO_DEEP"
  | "TOO_MANY_SUBAGENTS"
  | "AGENT_NOT_FOUND"
  | "AGENT_HOLDS_CLAIM"
  | "BUDGET_EXHAUSTED";

export interface RegisterAgentInput {
  name: string;
  role: AgentRole;
  runtime: AgentRuntime;
  capabilities: string[];
  budgetTokens?: number;
  metadata?: Record<string, unknown>;
  parentAgentId?: string;
}

export type RegisterResult =
  | { ok: true; agent: Agent }
  | { ok: false; code: RegistrationRefusalCode; message: string };

/** The records a deregistration removes (the agent and its subagents) or, when refused, why not. */
export type DeregisterResult =
  | { ok: true; dryRun: boolean; agentId: string; removed: string[]; message: string }
  | {
      ok: false;
      code: RegistrationRefusalCode;
      agentId: string;
      message: string;
      /** The agents that block it, with the reason each one does. */
      blockers: Array<{ agentId: string; reason: "holds_claim" | "budget_exhausted" }>;
    };

/**
 * Registers and removes agents in the registry.
 *
 * Registration keeps the hierarchy bounded (depth and fan-out). Deregistration
 * never destroys state that still matters: a budget owner (a root agent) that
 * holds a task claim or has an exhausted budget is refused, because removing it
 * would orphan the claim on the board or let a re-registration start with a
 * fresh budget. A subagent can always be removed; its parent keeps the claim
 * and the budget.
 */
export class AgentRegistrationService {
  constructor(
    private readonly store: Pick<
      AgentStore,
      "createAgent" | "getAgent" | "getChildren" | "listAgents" | "removeAgentCascade"
    >,
    private readonly now: () => Date = () => new Date()
  ) {}

  async register(input: RegisterAgentInput): Promise<RegisterResult> {
    let parent: Agent | undefined;
    if (input.parentAgentId) {
      parent = await this.store.getAgent(input.parentAgentId);
      if (!parent) {
        return {
          ok: false,
          code: "PARENT_NOT_FOUND",
          message: `Parent agent not found: ${input.parentAgentId}`,
        };
      }
      const parentDepth = await this.depthOf(parent);
      if (parentDepth + 1 >= MAX_AGENT_HIERARCHY_DEPTH) {
        return {
          ok: false,
          code: "HIERARCHY_TOO_DEEP",
          message:
            `Cannot nest deeper than ${MAX_AGENT_HIERARCHY_DEPTH} levels: ` +
            `"${parent.name}" is already at depth ${parentDepth}`,
        };
      }
      const siblings = await this.store.getChildren(parent.id);
      if (siblings.length >= MAX_AGENT_CHILDREN) {
        return {
          ok: false,
          code: "TOO_MANY_SUBAGENTS",
          message: `Agent "${parent.name}" already has the maximum ${MAX_AGENT_CHILDREN} subagents`,
        };
      }
    }

    const agent: Agent = {
      id: `agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: input.name,
      role: input.role,
      runtime: input.runtime,
      capabilities: input.capabilities,
      status: "idle",
      registeredAt: this.now().toISOString(),
      metadata: input.metadata,
      parentAgentId: input.parentAgentId,
      // The remote principal that registered the agent owns it; stdio registrations have none.
      ...(currentPrincipal() !== undefined ? { ownerPrincipal: currentPrincipal() } : {}),
      budget: input.budgetTokens
        ? {
            totalTokens: input.budgetTokens,
            meteredTokens: 0,
            reportedTokens: 0,
            usedTokens: 0,
            warningFraction: 0.8,
            hardStop: true,
          }
        : undefined,
    };
    // A subagent works on its parent's task.
    if (parent) {
      agent.currentTaskId = parent.currentTaskId;
      agent.currentTaskTitle = parent.currentTaskTitle;
    }

    await this.store.createAgent(agent);
    domainEventBus.publish(
      AgentRegisteredEvent.create({
        agentId: agent.id,
        agentName: agent.name,
        role: agent.role,
        runtime: agent.runtime,
        capabilities: agent.capabilities,
        parentAgentId: agent.parentAgentId,
      })
    );
    return { ok: true, agent };
  }

  /**
   * Remove an agent and its subagents. With `dryRun` nothing is written and the
   * result lists what a real call would remove (or why it would be refused).
   */
  async deregister(agentId: string, options: { dryRun?: boolean } = {}): Promise<DeregisterResult> {
    const dryRun = options.dryRun === true;
    const agents = await this.store.listAgents();
    const target = agents.find((a) => a.id === agentId);
    if (!target) {
      return {
        ok: false,
        code: "AGENT_NOT_FOUND",
        agentId,
        message: `Agent ${agentId} not found`,
        blockers: [],
      };
    }

    const subtree = collectSubtree(target, agents);
    // Only a budget owner (a root) holds a claim or a budget of its own; subagents
    // inherit both, so removing one releases nothing.
    const blockers = subtree
      .filter((a) => a.parentAgentId === undefined)
      .flatMap((a) => {
        const found: DeregisterBlocker[] = [];
        if (a.currentTaskId) found.push({ agentId: a.id, reason: "holds_claim" });
        if (isBudgetExhausted(a)) found.push({ agentId: a.id, reason: "budget_exhausted" });
        return found;
      });
    if (blockers.length > 0) {
      const claim = blockers.some((b) => b.reason === "holds_claim");
      return {
        ok: false,
        code: claim ? "AGENT_HOLDS_CLAIM" : "BUDGET_EXHAUSTED",
        agentId,
        blockers,
        message: claim
          ? `Agent ${agentId} holds a task claim: release_task or complete_task it (or reclaim_stale) before deregistering.`
          : `Agent ${agentId} has an exhausted budget: removing it would let a re-registration start with a fresh budget. Raise or reset the budget first.`,
      };
    }

    const removed = subtree.map((a) => a.id);
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        agentId,
        removed,
        message: `Dry run: would deregister ${countOf(removed.length, "agent record")}`,
      };
    }

    const removedCount = await this.store.removeAgentCascade(agentId);
    if (removedCount === 0) {
      return {
        ok: false,
        code: "AGENT_NOT_FOUND",
        agentId,
        message: `Agent ${agentId} not found`,
        blockers: [],
      };
    }
    domainEventBus.publish(
      AgentDeregisteredEvent.create({
        agentId,
        agentName: target.name,
        reason: "deregistered",
      })
    );
    return {
      ok: true,
      dryRun: false,
      agentId,
      removed,
      message: `Agent ${agentId} and ${countOf(removedCount - 1, "child agent")} deregistered`,
    };
  }

  /** Levels between `agent` and its root; bounded and cycle-safe so a malformed registry terminates. */
  private async depthOf(agent: Agent): Promise<number> {
    const seen = new Set<string>([agent.id]);
    let depth = 0;
    let current = agent;
    while (current.parentAgentId && depth < MAX_AGENT_HIERARCHY_DEPTH) {
      if (seen.has(current.parentAgentId)) break;
      const parent = await this.store.getAgent(current.parentAgentId);
      if (!parent) break;
      seen.add(parent.id);
      current = parent;
      depth++;
    }
    return depth;
  }
}

type DeregisterBlocker = { agentId: string; reason: "holds_claim" | "budget_exhausted" };

function collectSubtree(root: Agent, agents: Agent[]): Agent[] {
  const out: Agent[] = [root];
  const seen = new Set<string>([root.id]);
  for (let i = 0; i < out.length; i++) {
    for (const agent of agents) {
      if (agent.parentAgentId === out[i].id && !seen.has(agent.id)) {
        seen.add(agent.id);
        out.push(agent);
      }
    }
  }
  return out;
}
