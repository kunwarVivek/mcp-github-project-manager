# src/infrastructure/mcp — tool dispatch

`ToolDispatcher.dispatch` order (one OTel span `tool.<name>` around it):
1. `getTool` — unknown name throws `ProtocolError(METHOD_NOT_FOUND)`.
2. `ToolValidator.validate` — coercion + zod. (The MCP SDK already validated
   against the declared `inputSchema` before the handler ran.)
3. Budget gate — only for a call `isAiSpendingCall` names: the tools in
   `AI_SPENDING_TOOL_NAMES`, plus `agent_work` `get_task_context` and `checkout_task`
   with `strategy: "ai"`. A remote
   caller that names no `agentId` is bound server-side to the one root agent its
   principal registered (several → `AgentIdRequired`; orchestrators and stdio are
   not bound). `AgentBudgetService.reserveSpend` admits the call and holds its
   worst-case spend until the debit has landed, so concurrent calls cannot all pass
   one budget; debits parked unpaid in the ledger count against it until settled.
   A remote caller naming an agent that is not registered → `AgentIdRequired`.
   Exhausted or fully reserved → `BudgetExhausted`. The gate **fails
   closed**: a registry read error is `BudgetUnverified`, never "proceed".
4. Execute inside `traceContext.run`; mutating calls go through
   `audit.trackMutation` (read vs mutate comes from the action's declared
   `effect` via `classifyActionEffect` in `src/services/ops/action-policy.ts`;
   an `ok:false` result is audited as `error` with its code).
5. Budget debit — any tool with an `agentId` and `usage.tokens > 0`, **once per
   tool call**. Retried once; on failure the call still succeeds, the debit is
   parked in `UnpaidDebitLedger` and `_meta.budgetDebitFailed` is set
   (`budget-debit-meta.ts`). See `src/services/agent/CLAUDE.md`.
6. `ToolResultFormatter.formatSuccess`; `structuredContent` (the result object,
   as JSON) only if the tool has an `outputSchema`; every result carries
   `_meta.schemaVersion`.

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

## Typed results (`outputSchema`)

Two schemas per tool, on purpose:

- **Listed** (`tools/list`): `LISTED_OUTPUT_SCHEMA` (`shared/output-schema.ts`), the
  same compact result envelope for every tool (`ok, code, data, state, failures,
  nextActions, items, pageInfo, truncated, meta, replayed`, all optional, open).
  About 270 B per tool; budgeted in `tool-presets.test.ts`. No per-action
  variants: they cost ~130 KB of context per connection.
- **Full** (`fullOutputSchemaOf(tool)` in `compound-tool-definitions.ts`): the
  `anyOf` of the tool's actions' `output` specs plus `ActionRefusalSchema`
  (`ok:false, code, state?, failures?, nextActions`). This is the contract.
  `discover_tools {tool}` / `{action}` returns each action's own `output` JSON
  Schema on demand.

`structuredContent` is the result object itself, success or `ok:false` refusal
(still `isError` with the code in `_meta.error.code`). Executors that throw, and
dispatcher refusals (`PolicyDenied`, `BudgetExhausted`, `BudgetUnverified`,
`AgentIdRequired`, invalid arguments), are `isError` results with no
`structuredContent`; the SDK and `holdToOutputSchema` skip `isError`.

- The SDK **enforces** the listed schema: a non-error result without
  `structuredContent` fails with JSON-RPC `InvalidParams`. `register-tools.ts`
  (`holdToOutputSchema`) validates against the FULL schema first and turns any
  violation or missing `structuredContent` into `isError` +
  `_meta.error.code: "OutputContractViolation"` (data kept in `content`,
  violation logged), so a drifted executor stays inside the error contract. It is
  a safety net, not an excuse: the contract tests below must stay green.
- A result must be an **object**. Return arrays or scalars wrapped in one.
- The full schema forbids undeclared properties (zod objects emit
  `additionalProperties:false`): a field an executor adds must be added to the
  action's `output` spec. Use `z.looseObject` where the shape is genuinely open
  (AI `meta` payloads).
- JSON Schema cannot express `superRefine` (`ok:true` without `code`, list
  invariants); those hold in zod and the unit tests only.
- Guards: `src/__tests__/e2e/tools/output-contract.e2e.ts` drives every action
  through the dispatcher and validates `structuredContent` against the full
  schema; `tool-output-schemas.test.ts` covers success shapes the HTTP stub cannot
  reach (briefs, analytics, system) and the listing; the agent suites run their
  executors through `helpers/conformingExecutor.ts`;
  `register-tools.output.test.ts` covers the safety net.

## Resources are gated like tools

`resources.ts` readers use `resource-access.ts`: the preset must list the resource's
tool (and, for `attention/{role}`, the role), and a remote principal reads only its
own agents (`agent-ownership.ts`, the same rule `ToolDispatcher.principalGate` uses).
Refusals are `ProtocolError` with `data.code: "PolicyDenied"`. A new resource that
exposes agent or fleet data must go through these helpers.
