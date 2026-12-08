---
name: tool-surface-change
description: Use when adding, renaming or removing an MCP tool or a compound-tool action, or changing a tool's zod input schema, in this repo. Walks the 8 coupled files and runs one script that reports which step is missing.
---

# Tool surface change

The public MCP surface (tool and action counts, schemas) is pinned in
several places. A change that misses one passes locally and fails in CI.
The rules and file list are in `src/infrastructure/tools/CLAUDE.md` — read it first.

## Steps

1. Schema: `src/infrastructure/tools/compound/tools/<tool>/schema.ts` (map in `compound/tools/index.ts`).
2. Executor `case` with `need(...)` guards: `compound/tools/<tool>/executor.ts`.
3. `TOOL_CATALOG` entry: `compound/tools/discover_tools/executor.ts`.
4. Version bump: `compound/schema-version.ts` (enum value / optional field = minor;
   removed, renamed, narrowed or new required field = major; description = patch).
5. `pnpm run schema:snapshot` (never hand-edit the snapshot fixture; a hook blocks it).
6. Counts: `PUBLISHED_SURFACE` in `src/__tests__/e2e/utils/action-catalog.ts`;
   `count:*` markers in `CLAUDE.md`, `README.md`, `docs/TOOLS.md`,
   `docs/architecture.md`; the `(N actions)` line in `docs/TOOLS.md`;
   the `package.json` `description`.
7. New tool only: `compoundSchemas` + `compoundToolDefinitions`
   (`compound-tool-definitions.ts`), `register-executors.ts`,
   `TOOL_SCHEMA_VERSIONS`, `toBe(N)` in `tool-registration.test.ts`, and
   `AI_SPENDING_TOOL_NAMES` if it spends AI tokens.
8. Verify:

```bash
bash .claude/skills/tool-surface-change/verify.sh          # fast checks
bash .claude/skills/tool-surface-change/verify.sh --sweep  # + action sweep (slower)
```

Fix each failure the script names, then run it again until it passes.
