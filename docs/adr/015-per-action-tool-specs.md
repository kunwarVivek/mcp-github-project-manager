# ADR-015: Per-action tool specs

**Status:** Accepted
**Date:** 2026-12-07
**Deciders:** Vivek

## Context

A compound tool was one flat `z.object` with an `action` enum and every parameter of every action optional. The facts about one action were spread over five places that drifted apart: the schema, a `case` with `need(...)` guards, the `TOOL_CATALOG` list in `discover_tools`, an annotation per *tool* and a name-prefix heuristic (`classifyActionEffect`) that decided read versus write. A caller could not learn which parameters an action takes, `get_or_create` would have been classified as a read, and an unknown parameter was silently dropped.

## Decision

A tool is defined from `ActionSpec[]` (`compound/shared/spec.ts`):

```ts
{ name, effect: "read" | "write" | "destructive", summary /* one line, outcome first */,
  input: z.strictObject({...}) /* no `action` */, output?: zod }
```

- `defineSpecTool(name, specs)` builds `z.discriminatedUnion("action", …)`: each variant is strict, carries `action: z.literal(name)` and the summary as its description. Unknown parameters are rejected; per-action required parameters are enforced.
- Effects are data. `specToolDefinition` puts them on the tool definition (`actionEffects`); `classifyActionEffect` looks them up, an undeclared action is a `write`. The tool's `readOnlyHint` / `destructiveHint` annotations are derived from them. Tools not yet converted keep the old name heuristic until they are (one marked fallback in `services/ops/action-policy.ts`).
- `discover_tools` derives the catalog entry of a converted tool from its specs (`actionDetails`: effect, summary, required and optional parameters).
- The unknown-tool guard validates a spec tool's call with the zod schema before the SDK's JSON-schema check and answers with `isError` text naming the unknown parameter and the action's valid parameters, the missing required ones, or the expected type (`_meta.error.code: "InvalidArguments"`).
- Response contract v2 helpers: paging vocabulary `limit` + `cursor` + `view` (`pagingInput()` in `shared/contract.ts`); opaque cursors and `listFromConnection` / `listFromRestPage` in `domain/contract/paging.ts` (services build the `ListResult`, so they live in the domain); `project` / `projectList` (summary by default); `nextAction(tool, call, reason)` takes the effect from the target's specs and validates the call against its schema. A next-action's effect is always the target's declared effect, `dryRun` or not: the policy gate and audit use the declared effect, so read-only mode refuses a `dryRun` call to a write action and the advertised effect must say so. Next-actions hand-built in services (insights, briefs, doctor) must obey the same rule; a test checks every insight and brief next-action against the specs. The dispatcher returns a result `{ok:false, code}` with `isError: true` and `_meta.error.code`.

## How to add an action

1. `defineAction({...})` in `compound/tools/<tool>/schema.ts` and append it to the `defineSpecTool` list. List actions spread `pagingInput()` and return a `ListResult` projected with `projectList`; writes return an `ActionOutcome` with `nextAction`s.
2. Add the `case` to the executor; the parsed args are already narrowed to that action, so no `need(...)`.
3. Bump the tool in `schema-version.ts` (new required parameter or removed action = major), run `pnpm run schema:snapshot`, update `docs/TOOLS.md` and the counts.
4. A new converted tool is added to `specTools` in `compound/tools/index.ts` (guard) and its definition is `specToolDefinition(...)` in `compound-tool-definitions.ts`; its `TOOL_CATALOG` entry is `fromSpecs(tool, description)`.

## Consequences

### Positive
- One declaration per action; schema, effect, catalog and error messages cannot drift.
- Read-only mode no longer depends on how an action is named.
- Callers get precise errors for wrong calls.

### Negative
- Breaking: strict inputs reject parameters that used to be ignored; every converted tool bumps its schema major version.

### Trade-offs
- `output` schemas are declared per action but not published as MCP `outputSchema` (a tool has one `outputSchema`, its actions return different shapes); they are the contract tests check results against.
