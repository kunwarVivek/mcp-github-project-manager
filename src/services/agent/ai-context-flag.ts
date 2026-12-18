/**
 * Whether `get_task_context` may call the model (`AGENT_AI_CONTEXT=false` opts out).
 * Shared by `AgentContextService` and the budget gate; kept import-free so lightweight
 * consumers (the seed, `ai-spending-tools`) do not load the server's config and CLI.
 */
export function isAiContextEnabled(): boolean {
  return process.env.AGENT_AI_CONTEXT !== "false";
}
