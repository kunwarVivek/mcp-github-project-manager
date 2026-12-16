/**
 * The remote-principal ownership rule, shared by `ToolDispatcher` (tool calls) and
 * the MCP resource readers: a remote caller acts on, or reads, only agents its own
 * principal registered, unless it is listed in `REMOTE_ORCHESTRATOR_PRINCIPALS`.
 */

/** Registered owner of an agent: `found: false` when none exists; `ownerPrincipal` undefined when registered over stdio. */
export type AgentOwnerLookup = (
  agentId: string
) => Promise<{ found: boolean; ownerPrincipal?: string }>;

/** An agent the caller may not act on, with the human-readable reason. */
export interface AgentOwnershipRefusal {
  agentId: string;
  reason: string;
}

/**
 * First of `agentIds` that `principal` may not act on, or undefined when all are allowed.
 * Unknown agents pass (nothing to protect; the operation itself reports not-found).
 * Fails closed: when ownership cannot be read the agent is refused.
 */
export async function findOwnershipRefusal(
  principal: string,
  agentIds: readonly string[],
  lookup: AgentOwnerLookup,
  orchestrators: readonly string[]
): Promise<AgentOwnershipRefusal | undefined> {
  if (orchestrators.includes(principal)) return undefined;
  for (const agentId of agentIds) {
    let owner: { found: boolean; ownerPrincipal?: string };
    try {
      owner = await lookup(agentId);
    } catch (error) {
      return {
        agentId,
        reason: `Could not verify who owns agent ${agentId} (${error instanceof Error ? error.message : String(error)}); the call is refused rather than assumed safe`,
      };
    }
    if (!owner.found || owner.ownerPrincipal === principal) continue;
    return {
      agentId,
      reason:
        owner.ownerPrincipal === undefined
          ? `Agent ${agentId} was not registered by a remote principal; only principals in REMOTE_ORCHESTRATOR_PRINCIPALS may act as it`
          : `Agent ${agentId} belongs to another principal; a remote caller may act only as agents it registered itself`,
    };
  }
  return undefined;
}

/**
 * Why `principal` may not run an operator-only action (e.g. `agent_manage set_budget`), or
 * `undefined` when it may: stdio carries no principal and is the operator; a remote caller must
 * be listed in `REMOTE_ORCHESTRATOR_PRINCIPALS`. A budget set by the budgeted agent itself (or any
 * worker) is no hard stop.
 */
export function operatorOnlyRefusal(
  principal: string | undefined,
  orchestrators: readonly string[],
  action: string
): string | undefined {
  if (principal === undefined || orchestrators.includes(principal)) return undefined;
  return (
    `${action} is reserved for orchestrator principals (REMOTE_ORCHESTRATOR_PRINCIPALS) and the operator: ` +
    `a worker cannot set the budget that limits it`
  );
}
