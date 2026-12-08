# src/infrastructure/mcp — tool dispatch

`ToolDispatcher.dispatch` order (one OTel span `tool.<name>` around it):
1. `getTool` — unknown name throws `ProtocolError(METHOD_NOT_FOUND)`.
2. `ToolValidator.validate` — coercion + zod. (The MCP SDK already validated
   against the declared `inputSchema` before the handler ran.)
3. Budget gate — only when `agentId` is set **and** the tool is in
   `AI_SPENDING_TOOL_NAMES`. Exhausted → `isError` with code `BudgetExhausted`.
4. Execute inside `traceContext.run`; mutating calls go through
   `audit.trackMutation` (read vs mutate comes from the action's declared
   `effect` via `classifyActionEffect` in `src/services/ops/action-policy.ts`;
   an `ok:false` result is audited as `error` with its code).
5. Budget debit — any tool with an `agentId` and `usage.tokens > 0`, **once per
   tool call**. Retried once; on failure the call still succeeds, the debit is
   parked in `UnpaidDebitLedger` and `_meta.budgetDebitFailed` is set
   (`budget-debit-meta.ts`). See `src/services/agent/CLAUDE.md`.
6. `ToolResultFormatter.formatSuccess`; `structuredContent` only if the tool
   has an `outputSchema`; every result carries `_meta.schemaVersion`.

`dispatchTool` in `src/index.ts` wraps this with the shutdown gate and the
in-flight count.

## Error contract (ADR-007)

- JSON-RPC errors are only: unknown tool / known tool with no handler
  (`METHOD_NOT_FOUND`) and a call during shutdown (`INTERNAL_ERROR`).
  The class is `ProtocolError` (`McpError` is an alias in `ToolRegistry.ts`).
- Every other failure returns `{content, isError: true}` with the stable code
  in `_meta.error.code`, so the model can recover.
- An executor may throw. The dispatcher catches it and converts it through
  `ToolValidator.handleToolError` → `mapGitHubError` (401/403/404/422/
  rate-limit/5xx, with actionable text). Only a `METHOD_NOT_FOUND`
  `ProtocolError` escapes as JSON-RPC. Do not add another escape path.
