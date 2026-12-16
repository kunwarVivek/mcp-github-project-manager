import { INVALID_REQUEST, ProtocolError } from "@modelcontextprotocol/server";
import type { Agent } from "../../domain/agent-orchestration-types";
import type { InsightRole } from "../../domain/insights/types";
import { getRemoteOrchestratorPrincipals, MCP_TOOL_PRESET } from "../../env";
import { presetAllows, type ToolPreset } from "../tools/compound/tool-presets";
import { type AgentOwnerLookup, findOwnershipRefusal } from "./agent-ownership";
import { currentPrincipal } from "./caller-context";

/** Code carried in the refusal's `data`, the same one tool refusals use in `_meta.error.code`. */
const POLICY_DENIED = "PolicyDenied";

/**
 * The compound tool whose data a resource exposes: a connection may read the resource
 * only when its preset lists that tool. Resources not listed here (the server config)
 * are open to every preset.
 */
const RESOURCE_TOOL: Record<string, string> = {
  agents: "agent_manage",
  attention: "insights",
  "attention-worker": "insights",
  projects: "manage_project",
  "current-sprint": "manage_sprints",
  milestones: "manage_milestones",
};

/** Insight roles each preset's session may read as digests; `all` reads every role. */
const PRESET_ROLES: Record<Exclude<ToolPreset, "all">, readonly InsightRole[]> = {
  worker: ["worker"],
  reviewer: ["reviewer"],
  orchestrator: ["orchestrator", "worker", "reviewer"],
  pm: ["pm", "em", "exec"],
  exec: ["exec"],
};

function denied(message: string, details: Record<string, unknown>): ProtocolError {
  return new ProtocolError(INVALID_REQUEST, `${POLICY_DENIED}: ${message}`, {
    code: POLICY_DENIED,
    ...details,
  });
}

/** Deps the resource gates need; each is read on every call. */
export interface ResourceAccessDeps {
  /** The preset of this connection; absent = the process default (`MCP_TOOL_PRESET`). */
  toolPreset?: ToolPreset;
  agentOwner: AgentOwnerLookup;
  /** Defaults to `REMOTE_ORCHESTRATOR_PRINCIPALS`. */
  orchestratorPrincipals?: () => readonly string[];
}

/** Refuses a resource whose tool is outside the connection's preset (and, for digests, a role outside it). */
export function assertPresetAllowsResource(
  deps: ResourceAccessDeps,
  resource: string,
  role?: InsightRole
): void {
  const preset = deps.toolPreset ?? MCP_TOOL_PRESET;
  const tool = RESOURCE_TOOL[resource];
  if (tool !== undefined && !presetAllows(preset, tool)) {
    throw denied(
      `the "${preset}" preset does not include ${tool}, so this resource is unavailable`,
      {
        policy: "preset",
        preset,
        tool,
      }
    );
  }
  if (role !== undefined && preset !== "all" && !PRESET_ROLES[preset].includes(role)) {
    throw denied(`the "${preset}" preset cannot read the ${role} digest`, {
      policy: "preset",
      preset,
      role,
    });
  }
}

/** Refuses a remote principal reading the digest of an agent it does not own. Local (no principal) is not gated. */
export async function assertCanReadAgent(deps: ResourceAccessDeps, agentId: string): Promise<void> {
  const principal = currentPrincipal();
  if (principal === undefined) return;
  const refusal = await findOwnershipRefusal(
    principal,
    [agentId],
    deps.agentOwner,
    (deps.orchestratorPrincipals ?? getRemoteOrchestratorPrincipals)()
  );
  if (refusal === undefined) return;
  throw denied(refusal.reason, { policy: "agent-ownership", agentId, principal });
}

/**
 * The agents a caller may see: everything locally, the principal's own agents for a
 * remote caller (every agent for an orchestrator principal). A remote caller sees
 * `ownerPrincipal` only on its own agents.
 */
export function visibleAgents(deps: ResourceAccessDeps, agents: readonly Agent[]): Agent[] {
  const principal = currentPrincipal();
  if (principal === undefined) return [...agents];
  const orchestrator = (deps.orchestratorPrincipals ?? getRemoteOrchestratorPrincipals)().includes(
    principal
  );
  return agents
    .filter((agent) => orchestrator || agent.ownerPrincipal === principal)
    .map((agent) => {
      if (agent.ownerPrincipal === principal || agent.ownerPrincipal === undefined) return agent;
      const { ownerPrincipal: _hidden, ...rest } = agent;
      return rest;
    });
}
