# src/infrastructure/tools — MCP tool definitions

Abbreviation: `C/` = `compound/`. Dispatch order and error contract live in
`../mcp/CLAUDE.md`.

## Surface

- Only **compound** tools are public (`ToolRegistry._publicTools`,
  `getToolsForMCP`). Granular tools stay in `_internalTools` as implementation
  contracts. An executor registered under a granular name is dead code.
- JSON Schema comes from zod 4 `z.toJSONSchema({io:'input'})` in `toJsonSchema`
  (`C/compound-tool-definitions.ts`), not in `ToolRegistry`. It merges a
  discriminated union's `oneOf` into one schema with a top-level `action` enum.
  Guard: `src/__tests__/unit/infrastructure/tools/schema-generation.test.ts`.
- `MCP_TOOL_GROUPS` filters the listing by each tool's `group`
  (`core|ai|agents|events|system`). Run `check:docs` with it unset.

## Add an action to an existing compound tool

1. Add it to the zod schema in `C/tools/<tool>/schema.ts` (`action` enum, or a new
   member of the `z.discriminatedUnion("action", …)` for `agent_work` / `agent_manage`).
2. Add a `case` to the `executeXxx` switch in `C/tools/<tool>/executor.ts`. Guard
   every required argument with `need(...)` (`C/shared/errors.ts`) — a missing guard
   crashes with a TypeError and the action sweep reports `crash-before-request`.
3. Add the action to `TOOL_CATALOG` (`C/tools/discover_tools/executor.ts`; `discover_tools`
   reads it, `tool-registration.test.ts` checks it matches the schema).
4. Bump the tool in `C/schema-version.ts`: new enum value / optional field =
   minor; removed, renamed, narrowed or new required field = major;
   description only = patch. Then `pnpm run schema:snapshot`.
   `schema-snapshot.test.ts` fails on a schema change without a bump **and** on
   a bump without a change.
5. Update the counts: `PUBLISHED_SURFACE` in
   `src/__tests__/e2e/utils/action-catalog.ts`; the `<!-- count:actions -->`
   markers in `/CLAUDE.md`, `README.md`, `docs/TOOLS.md`, `docs/architecture.md`;
   the per-tool `(N actions)` line in `docs/TOOLS.md`; the
   `"N tools (M actions)"` phrase in `package.json` `description`.
6. Verify: `pnpm run check:docs && pnpm run test:e2e:sweep && pnpm run test:e2e:coverage`.

## Add a new top-level tool

All of the above, plus:
- Add the schema to the `compoundSchemas` map and an entry (`name`, `title`,
  `description`, `schema`, `annotations`, `group`) to `compoundToolDefinitions`
  in `C/compound-tool-definitions.ts`.
- Register the executor in `C/register-executors.ts`.
- Add the name to `TOOL_SCHEMA_VERSIONS` — `toMcpTool` throws without it.
- Update `expect(tools.length).toBe(N)` in `tool-registration.test.ts` and the
  `count:tools` markers.
- If the tool spends AI tokens, add it to `AI_SPENDING_TOOL_NAMES`
  (`ai-spending-tools.ts`). Otherwise the budget gate skips it.
- Do not touch `src/index.ts`; it registers everything from `getToolsForMCP()`.

## Traps

- **Executor construction (ADR-006):** executors never call `di.resolve`. They
  build per call through `createGitHubFactory()` (`tool-factory.ts`) or
  `createProjectManagementService` from `src/container`. Never cache a factory
  at module level — it re-resolves auth each call so a rotated token works.
  Process-wide state must be a module singleton (e.g. `UnpaidDebitLedger.shared`).
  The one exception is state the server must share with its other components: the
  event store, subscription manager, audit log, insight and doctor services. A tool reads
  them through `C/shared/runtime.ts` (resolved from the container, never built per call),
  because a second instance would not see the first one's buffers, queue or snapshot memo.
  Tests mock `shared/runtime`.
- `coerceParameters` (`ParameterCoercion.ts`) coerces a top-level object and,
  for discriminated unions, the variant the `action` selects. Test new actions
  with string arguments.
- Audit and `MCP_READ_ONLY` use each action's declared `effect` (ADR-015). An
  undeclared action of a spec tool counts as a write. Never declare a mutation
  `read`.
- Annotations are derived from the action effects (`specToolDefinition`); do not
  hand-set `readOnlyHint`/`destructiveHint` on a spec tool.
- Duplicate tool names overwrite silently (stderr only).
- `scripts/check-doc-counts.js` imports `ToolRegistry.ts` with dummy env. A
  top-level side effect in the registry import chain breaks it.
