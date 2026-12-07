import type { AgentQueryService } from "../../services/agent/AgentQueryService";
import type { CopilotWorkerService } from "../../services/agent/CopilotWorkerService";
import { AgentStore } from "../agent/AgentStore";
import { buildAgentQueryService, buildCopilotWorkerService } from "../agent/agent-services";
import { resolveGitHubAuth } from "../github/auth/resolveGitHubAuth";
import { lazyOpsPolicy } from "./compound/tools/agent_work/ops-policy";
import { createGitHubFactory } from "./tool-factory";

/**
 * Process-wide service instances shared by tools, compound executors and index.ts,
 * so every caller sees the same AgentStore (and its cache) instead of building its own.
 */
let agentStore: AgentStore | undefined;
// Rebuilt only when the credential identity changes (like getPMS), so the per-Octokit
// rate-limit budget carries across calls and a rotated or switched token is still picked up.
let agentQueryService: { key: string; service: AgentQueryService } | undefined;
let copilotWorkerService: { key: string; service: CopilotWorkerService } | undefined;

function credentialKey(): string {
  const auth = resolveGitHubAuth();
  return `${auth.mode}:${auth.source}`;
}

export function getSharedAgentStore(): AgentStore {
  if (!agentStore) {
    agentStore = new AgentStore(createGitHubFactory());
  }
  return agentStore;
}

/**
 * The agent read side (`get_my_state`, activity, swarm status, the dashboard) on the shared
 * registry. One instance for every caller, like `getSharedAgentStore`.
 */
export function getAgentQueryService(): AgentQueryService {
  const key = credentialKey();
  if (agentQueryService?.key !== key) {
    agentQueryService = {
      key,
      service: buildAgentQueryService(createGitHubFactory(), getSharedAgentStore(), lazyOpsPolicy),
    };
  }
  return agentQueryService.service;
}

/** The Copilot worker bridge on the configured repository; `COPILOT_AGENT_ENABLED` gates every call. */
export function getCopilotWorkerService(): CopilotWorkerService {
  const key = credentialKey();
  if (copilotWorkerService?.key !== key) {
    copilotWorkerService = {
      key,
      service: buildCopilotWorkerService(
        createGitHubFactory(),
        getSharedAgentStore(),
        lazyOpsPolicy
      ),
    };
  }
  return copilotWorkerService.service;
}

/** Drop memoized services so tests get a fresh instance. */
export function resetSharedServicesForTests(): void {
  agentStore = undefined;
  agentQueryService = undefined;
  copilotWorkerService = undefined;
}
