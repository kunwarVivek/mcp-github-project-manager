import type { OpsPolicyProvider } from "../../domain/policy";
import { COPILOT_AGENT_ENABLED } from "../../env";
import { AgentBudgetService } from "../../services/agent/AgentBudgetService";
import { AgentContextService } from "../../services/agent/AgentContextService";
import { AgentHeartbeatResolver } from "../../services/agent/AgentHeartbeatResolver";
import { AgentMetricsService } from "../../services/agent/AgentMetricsService";
import { AgentQueryService } from "../../services/agent/AgentQueryService";
import { CopilotWorkerService } from "../../services/agent/CopilotWorkerService";
import { TaskCheckoutService } from "../../services/agent/TaskCheckoutService";
import { WorkProductService } from "../../services/agent/WorkProductService";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory";
import type { AgentStore } from "./AgentStore";
import { ItemHeartbeatStore } from "./ItemHeartbeatStore";
import { WorkProductStore } from "./WorkProductStore";

/** The agent read side (`get_my_state`, activity, swarm status, the dashboard) on one registry. */
export function buildAgentQueryService(
  factory: GitHubRepositoryFactory,
  store: AgentStore,
  opsPolicy?: OpsPolicyProvider
): AgentQueryService {
  const checkout = new TaskCheckoutService(factory, store, new AgentContextService(factory));
  return new AgentQueryService({
    factory,
    store,
    budgets: new AgentBudgetService(store),
    heartbeats: new AgentHeartbeatResolver(new ItemHeartbeatStore(factory)),
    workProducts: new WorkProductStore(factory),
    completedToday: () =>
      new AgentMetricsService(factory, store, new WorkProductStore(factory)).getCompletedToday(),
    reworkFeedback: (issueNumber) => checkout.getReworkFeedback(issueNumber),
    ...(opsPolicy === undefined ? {} : { opsPolicy }),
  });
}

/** The Copilot worker bridge; `COPILOT_AGENT_ENABLED` gates every call. */
export function buildCopilotWorkerService(
  factory: GitHubRepositoryFactory,
  store: AgentStore,
  policy?: OpsPolicyProvider
): CopilotWorkerService {
  return new CopilotWorkerService({
    factory,
    store,
    checkout: new TaskCheckoutService(
      factory,
      store,
      new AgentContextService(factory),
      undefined,
      undefined,
      undefined,
      undefined,
      policy
    ),
    workProducts: new WorkProductService(factory, new WorkProductStore(factory), store, policy),
    enabled: COPILOT_AGENT_ENABLED,
  });
}
