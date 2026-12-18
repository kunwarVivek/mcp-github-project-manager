import {
  type Agent,
  type AgentRole,
  type AgentRuntime,
  agentKey,
  DEFAULT_AGENT_BUDGET_TOKENS,
  MAX_AGENT_CHILDREN,
  MAX_AGENT_HIERARCHY_DEPTH,
} from "../../domain/agent-orchestration-types";
import { AgentDeregisteredEvent, AgentRegisteredEvent } from "../../domain/events/AgentEvents";
import { domainEventBus } from "../../domain/events/DomainEventBus";
import {
  defaultOpsPolicyDocument,
  type OpsPolicyProvider,
  staleMinutesFor,
} from "../../domain/policy";
import { countOf } from "../../domain/text";
import {
  getAgentRegisterBudgetCapTokens,
  getPrincipalMaxAgents,
  getRemoteOrchestratorPrincipals,
} from "../../env";
import {
  AgentKeyInUseError,
  type AgentStore,
  agentKeyOf,
  PrincipalAgentLimitError,
} from "../../infrastructure/agent/AgentStore";
import { currentPrincipal } from "../../infrastructure/mcp/caller-context";
import type { AgentBudgetService } from "./AgentBudgetService";
import type { AgentHeartbeatResolver } from "./AgentHeartbeatResolver";
import { isAgentStale, isBudgetExhausted, staleThresholdMs } from "./AgentStaleness";
import { PROCESS_INSTANCE_ID } from "./ProcessInstance";

/** Why a registration or deregistration was refused. */
export type RegistrationRefusalCode =
  | "PARENT_NOT_FOUND"
  | "HIERARCHY_TOO_DEEP"
  | "TOO_MANY_SUBAGENTS"
  | "AGENT_NOT_FOUND"
  | "AGENT_HOLDS_CLAIM"
  | "BUDGET_EXHAUSTED"
  | "DEBITS_UNSETTLED"
  | "AGENT_KEY_IN_USE"
  | "PRINCIPAL_AGENT_LIMIT";

export interface RegisterAgentInput {
  name: string;
  role: AgentRole;
  runtime: AgentRuntime;
  capabilities: string[];
  budgetTokens?: number;
  metadata?: Record<string, unknown>;
  parentAgentId?: string;
  /** Login of the credential or actor registering; the third part of the agent key. Defaults to the remote principal, else `local`. */
  ownerLogin?: string;
}

export type RegisterResult =
  /** `resumed`: the identity already had a record, returned with its budget, claims and task intact. */
  | { ok: true; agent: Agent; resumed: boolean }
  | { ok: false; code: RegistrationRefusalCode; message: string; limit?: number };

/** The records a deregistration removes (the agent and its subagents) or, when refused, why not. */
export type DeregisterResult =
  | { ok: true; dryRun: boolean; agentId: string; removed: string[]; message: string }
  | {
      ok: false;
      code: RegistrationRefusalCode;
      agentId: string;
      message: string;
      /** The agents that block it, with the reason each one does. */
      blockers: DeregisterBlocker[];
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
  /**
   * @param heartbeats - Resolves the freshest beat of an agent holding a task (it beats onto the
   *     board item, not the registry). Without it the registry beat is the only liveness evidence.
   * @param opsPolicy - Supplies the stale limit of the record's role. Defaults to the policy defaults.
   * @param instanceId - This process's identity; tests pass their own.
   */
  constructor(
    private readonly store: Pick<
      AgentStore,
      | "createAgent"
      | "getAgent"
      | "getChildren"
      | "listAgents"
      | "removeAgentCascade"
      | "updateAgent"
    >,
    private readonly now: () => Date = () => new Date(),
    private readonly heartbeats?: Pick<AgentHeartbeatResolver, "resolve">,
    private readonly opsPolicy: OpsPolicyProvider = {
      get: async () => defaultOpsPolicyDocument(new Date()),
    },
    private readonly instanceId: string = PROCESS_INSTANCE_ID,
    /** Cap on `budgetTokens` for a remote caller that is not an orchestrator. */
    private readonly budgetCapTokens: () => number = getAgentRegisterBudgetCapTokens,
    private readonly orchestrators: () => readonly string[] = getRemoteOrchestratorPrincipals,
    /** Most live agents a remote principal that is not an orchestrator may own. */
    private readonly maxAgents: () => number = getPrincipalMaxAgents,
    /**
     * Pays the unpaid metered debits a root owes before it is removed. Without it, deregistering
     * a root sheds its parked debits: they would sit unpaid, owed to nobody who can ever pay them.
     */
    private readonly debits?: Pick<AgentBudgetService, "settleUnpaidDebits" | "owedDebits">
  ) {}

  /**
   * Register an agent, or resume it: an identity (name, runtime, owner login) that already has a
   * record gets that record back, budget, claims and task intact. A second live process using the
   * identity while its owner is heard from within the stale limit is refused `AGENT_KEY_IN_USE`;
   * a record gone stale is taken over by the caller.
   */
  async register(input: RegisterAgentInput): Promise<RegisterResult> {
    const key = this.keyFor(input);
    // Serialize registrations of one identity in this process: lookup and create must not interleave.
    const previous = registrationLocks.get(key) ?? Promise.resolve();
    const run = previous.then(
      () => this.registerLocked(input, key),
      () => this.registerLocked(input, key)
    );
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    registrationLocks.set(key, tail);
    try {
      return await run;
    } finally {
      if (registrationLocks.get(key) === tail) registrationLocks.delete(key);
    }
  }

  private keyFor(input: RegisterAgentInput): string {
    const owner = input.ownerLogin ?? currentPrincipal() ?? "local";
    // A subagent's identity is scoped to its parent: siblings of one name under different parents are different agents.
    return agentKey(
      input.name,
      input.runtime,
      input.parentAgentId ? `${owner}@${input.parentAgentId}` : owner
    );
  }

  private async resume(existing: Agent, input: RegisterAgentInput): Promise<RegisterResult> {
    if (existing.parentAgentId === undefined && existing.instanceId !== this.instanceId) {
      const lastSeen = await this.lastSeen(existing);
      const limitMinutes = staleMinutesFor((await this.opsPolicy.get()).stale, existing.role);
      const live = !isAgentStale(
        existing,
        this.now().getTime(),
        staleThresholdMs(limitMinutes),
        lastSeen
      );
      const inUse = (): RegisterResult => ({
        ok: false,
        code: "AGENT_KEY_IN_USE",
        message:
          `Agent "${input.name}" (${input.runtime}) is in use by another live process: its heartbeat is ` +
          `within the ${limitMinutes} min stale limit. Read its state with get_my_state by name, ` +
          `register under a different name, or wait until it goes stale.`,
      });
      if (live && existing.instanceId !== undefined) return inUse();
      // Takeover: the caller owns the identity now. The registry beat is refreshed so reclaim
      // does not judge the held task stale before the caller's first heartbeat. Decided on the
      // fresh record inside the commit: a process that took the identity since it was read
      // (its instance differs from the one judged stale) wins, and this caller is refused.
      const timestamp = this.now().toISOString();
      const taken = await this.store.updateAgent(existing.id, (fresh) =>
        fresh.instanceId !== existing.instanceId
          ? fresh
          : {
              ...fresh,
              agentKey: fresh.agentKey ?? this.keyFor(input),
              instanceId: this.instanceId,
              lastHeartbeat: timestamp,
            }
      );
      if (taken.instanceId !== this.instanceId) return inUse();
      return { ok: true, agent: taken, resumed: true };
    }
    return { ok: true, agent: existing, resumed: true };
  }

  /** The freshest beat of `agent`: the board item's for a working agent, else the registry's. */
  private async lastSeen(agent: Agent): Promise<string | undefined> {
    if (!agent.currentTaskId || !this.heartbeats) return agent.lastHeartbeat;
    const registry = await this.store.listAgents();
    return (await this.heartbeats.resolve(registry, [agent])).get(agent.id)?.lastHeartbeat;
  }

  private async registerLocked(input: RegisterAgentInput, key: string): Promise<RegisterResult> {
    const existing = (await this.store.listAgents()).find((a) => agentKeyOf(a) === key);
    if (existing) return this.resume(existing, input);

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
      agentKey: key,
      instanceId: this.instanceId,
      metadata: input.metadata,
      parentAgentId: input.parentAgentId,
      // The remote principal that registered the agent owns it; stdio registrations have none.
      ...(currentPrincipal() !== undefined ? { ownerPrincipal: currentPrincipal() } : {}),
      // Only a NEW identity gets a budget from here (`resume` never touches one). A remote caller
      // that is not an orchestrator cannot grant itself more than the cap; the store hands a
      // re-registered identity its remembered spend (see `AgentStore.createAgent`).
      // A root ALWAYS gets an explicit budget: one left unset would fall back to the standard
      // agent budget at the first debit, outside the cap. A subagent has none unless it asks.
      budget:
        parent && !input.budgetTokens
          ? undefined
          : {
              totalTokens: this.cappedBudget(input.budgetTokens || DEFAULT_AGENT_BUDGET_TOKENS),
              meteredTokens: 0,
              reportedTokens: 0,
              usedTokens: 0,
              warningFraction: 0.8,
              hardStop: true,
            },
    };
    // A subagent works on its parent's task.
    if (parent) {
      agent.currentTaskId = parent.currentTaskId;
      agent.currentTaskTitle = parent.currentTaskTitle;
    }

    try {
      await this.store.createAgent(agent, this.agentLimit());
    } catch (error) {
      if (error instanceof PrincipalAgentLimitError) {
        return {
          ok: false,
          code: "PRINCIPAL_AGENT_LIMIT",
          limit: error.limit,
          message:
            `Principal ${error.principal} already owns ${error.limit} live agents (PRINCIPAL_MAX_AGENTS). ` +
            `Resume an existing identity (register with its name and runtime returns its record), ` +
            `or deregister one it no longer needs; deregistering does not reset its spend.`,
        };
      }
      if (!(error instanceof AgentKeyInUseError)) throw error;
      // Another process registered this identity between the lookup and the create: it is the
      // record now, so resume it (or refuse as in use) instead of creating a second one.
      const winner = await this.store.getAgent(error.existingId);
      return winner ? this.resume(winner, input) : this.registerLocked(input, key);
    }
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
    return { ok: true, agent, resumed: false };
  }

  /** The live-agent limit that applies to this caller: none for stdio and orchestrator principals. */
  private agentLimit(): number | undefined {
    const principal = currentPrincipal();
    return principal === undefined || this.orchestrators().includes(principal)
      ? undefined
      : this.maxAgents();
  }

  private cappedBudget(requested: number): number {
    const principal = currentPrincipal();
    if (principal === undefined || this.orchestrators().includes(principal)) return requested;
    return Math.min(requested, this.budgetCapTokens());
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

    // Parked debits belong to the budget of the subtree's root: removing the subtree would strand
    // those its agents spent (a re-registration mints a new id; a gone spender's debit is dropped).
    // A dry run only inspects them; a real call pays them first and refuses while any stays unpaid.
    const owing: DeregisterBlocker[] = [];
    if (this.debits) {
      const inSubtree = new Set(subtree.map((a) => a.id));
      const rootId = (await this.rootOf(target, agents)).id;
      const unpaid = dryRun
        ? await this.debits.owedDebits(rootId)
        : (await this.debits.settleUnpaidDebits(rootId)).outstanding;
      const spenders = new Set(unpaid.map((d) => d.agentId).filter((id) => inSubtree.has(id)));
      for (const id of spenders) owing.push({ agentId: id, reason: "unpaid_debits" });
    }
    if (owing.length > 0) {
      return {
        ok: false,
        code: "DEBITS_UNSETTLED",
        agentId,
        blockers: owing,
        message: `Agent ${agentId} owes token debits the registry has not accepted yet: removing it would strand them. Retry deregister shortly, once the registry is writable.`,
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

  /** The root of `agent`'s hierarchy, from the listing already read; cycle-safe. */
  private async rootOf(agent: Agent, agents: Agent[]): Promise<Agent> {
    const byId = new Map(agents.map((a) => [a.id, a]));
    const seen = new Set<string>([agent.id]);
    let current = agent;
    while (current.parentAgentId && !seen.has(current.parentAgentId)) {
      const parent = byId.get(current.parentAgentId);
      if (!parent) break;
      seen.add(parent.id);
      current = parent;
    }
    return current;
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

/** In-flight registrations by identity key (see {@link AgentRegistrationService.register}). */
const registrationLocks = new Map<string, Promise<void>>();

type DeregisterBlocker = {
  agentId: string;
  reason: "holds_claim" | "budget_exhausted" | "unpaid_debits";
};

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
