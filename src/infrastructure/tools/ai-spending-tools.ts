import { isAiContextEnabled } from "../../services/agent/AgentContextService";

/**
 * Public tools whose actions all spend server-side AI tokens. Used for AI-degradation
 * reporting (compound executors); the budget gate asks {@link isAiSpendingCall}, which also
 * covers the single `agent_work` actions that spend.
 */
export const AI_SPENDING_TOOL_NAMES = ["ai_generate", "ai_analyze", "ai_plan"] as const;

const AI_SPENDING_TOOL_SET: ReadonlySet<string> = new Set(AI_SPENDING_TOOL_NAMES);

export function isAiSpendingTool(toolName: string): boolean {
  return AI_SPENDING_TOOL_SET.has(toolName);
}

/**
 * `agent_work` actions that call the model: `get_task_context` (AI suggestions, unless
 * AGENT_AI_CONTEXT=false) and `checkout_task` with `strategy: "ai"`.
 */
function agentWorkSpends(args: unknown): boolean {
  const bag = (args !== null && typeof args === "object" ? args : {}) as Record<string, unknown>;
  return (
    (bag.action === "get_task_context" && isAiContextEnabled()) ||
    (bag.action === "checkout_task" && bag.strategy === "ai")
  );
}

/** Whether this call may spend AI tokens, so the budget gate binds an agent to it and reserves its spend. */
export function isAiSpendingCall(toolName: string, args: unknown): boolean {
  return isAiSpendingTool(toolName) || (toolName === "agent_work" && agentWorkSpends(args));
}
