<!-- project-manual:start -->
# mcp-github-project-manager

An MCP stdio server that exposes GitHub Projects v2 (issues, PRs, milestones,
sprints, agent orchestration, AI planning) as <!-- count:tools -->21<!-- /count --> compound tools with
<!-- count:actions -->210<!-- /count --> actions. TypeScript, ESM, DDD layers.

## How these instructions are organized

This file is always loaded. It holds only what applies everywhere. Each area
has its own `CLAUDE.md`, which loads when you work in that directory. Read the
area file before you change code there.

| Area | Read it before you change… |
|------|----------------------------|
| [`src/domain/`](src/domain/CLAUDE.md) | entities, value objects, domain types and zod schemas |
| [`src/infrastructure/tools/`](src/infrastructure/tools/CLAUDE.md) | a tool, an action, or a tool schema (8 files move together) |
| [`src/infrastructure/mcp/`](src/infrastructure/mcp/CLAUDE.md) | `ToolDispatcher`, the error contract, the budget gate, audit |
| [`src/infrastructure/github/`](src/infrastructure/github/CLAUDE.md) | a repository, a GraphQL query, rate limits, pagination |
| [`src/infrastructure/github/auth/`](src/infrastructure/github/auth/CLAUDE.md) | credentials, the token chain, OAuth, `gh` |
| [`src/infrastructure/http/`](src/infrastructure/http/CLAUDE.md) | webhooks, `/events/*`, inbound auth |
| [`src/infrastructure/agent/`](src/infrastructure/agent/CLAUDE.md) | the agent registry storage (`AgentStore`, heartbeats) |
| [`src/services/agent/`](src/services/agent/CLAUDE.md) | checkout, heartbeat staleness, agent budgets |
| [`src/services/ai/`](src/services/ai/CLAUDE.md) | AI providers, model roles, prompts, usage metering |
| [`src/__tests__/`](src/__tests__/CLAUDE.md) | any test |

- `AGENTS.md` in each directory is a **symlink** to the `CLAUDE.md` beside it.
  Edit `CLAUDE.md` only. Never replace a symlink with a copy.
- Generated blocks below (GitNexus, Beads) are owned by their tools; do not
  hand-edit them. Refresh with `node .gitnexus/run.cjs analyze` (writes through
  the symlink) and `bd setup claude`. Do **not** run `bd setup codex`: it
  refuses to write through the `AGENTS.md` symlink. Its hooks and skill are
  already installed, so its "no beads section found" warning is expected.
- Shared Claude Code setup (tracked): `.claude/settings.json` hooks run Biome
  on every edited file and block hand edits to both lockfiles, the schema
  snapshot fixture and `.env*`; skills `tool-surface-change` (with
  `verify.sh`) and `release` (user-only); `.mcp.json` adds `context7` and
  `project-manager-dev` — this server from `build/`, which starts only when
  `DOGFOOD_GITHUB_OWNER` / `DOGFOOD_GITHUB_REPO` name a **throwaway** repo
  (its calls are live).
- Put a rule in the deepest file whose directory contains all the code it
  governs. Put it here only if it applies to the whole repo.
- Deeper references (read on demand, not up front):
  `CONTEXT.md` — domain glossary (token provenances, agent hierarchy, budgets);
  `docs/adr/` — one ADR per decision, read the ones for your area;
  `docs/CONFIGURATION.md` — every env var; `docs/agents/` — how skills use the
  tracker and triage labels; `CONTRIBUTING.md` — PR flow.

## Toolchain

| Layer | Version | Notes |
|-------|---------|-------|
| Node | **26** (`.node-version`) | floor is `>=22.15.0` (`engines`); CI tests 22.x + 24.x + 26.x, Docker uses `node:26-slim` |
| Package manager | **npm or pnpm** | both supported, both lockfiles committed and kept in sync; deliberately NOT pinned in `package.json`. CI runs the full build under **both** — that matrix catches a dep that resolves under only one (e.g. an undeclared import present only as an npm-hoisted transitive) |
| TypeScript | **7.0.2** | `tsc -p tsconfig.build.json` emits; `postbuild` adds `.js` extensions |
| Vite | **8.4.x** | dev-only, vitest's peer; pinned so the resolution is not a lottery |
| Vitest | **5.x** | test runner (not Jest) |
| Biome | **2.6.x** | lint + format; `pnpm run lint` must exit 0. Markdown/YAML formatters are off in `biome.json`; their linters stay on |

Stable/LTS only: no beta, alpha, rc or `next` tags anywhere in the dependency
tree. Adopt a new dependency release only after the full gate passes on it.

## Commands

Every script is package-manager agnostic (`npm run x` = `pnpm run x`).

| Task | Command |
|------|---------|
| **Gate (run before you hand off)** | `pnpm run build && pnpm run typecheck && pnpm run lint && pnpm test` |
| Build | `pnpm run build` (tsc → `fix-imports.js` → chmod) |
| Typecheck | `pnpm run typecheck` (src + examples, then src + tests) |
| Dev (watch) | `pnpm run dev` (tsx — `ts-node` cannot load under TS 7) |
| Unit tests | `pnpm test` · core only `pnpm run test:core` · AI `pnpm run test:ai` · one file `pnpm vitest run <path-or-pattern>` |
| E2E (mock) | `pnpm run test:e2e` · tools `pnpm run test:e2e:tools` |
| Real-API regression (the seed) | `GITHUB_TOKEN=$(gh auth token) pnpm run seed:smoke` · `pnpm run seed` (full tier) · `SEED_TRANSPORT=http` (Streamable HTTP) · `docker compose --profile platform up --build --abort-on-container-exit --exit-code-from seed-remote seed-remote` (whole platform) · nightly `seed-nightly.yml`. No vitest suite uses the live API |
| E2E runner | `pnpm run e2e` — `--suite <name>`, `--json <path>` (mock only) |
| Action sweep | `pnpm run test:e2e:sweep` · gate `pnpm run test:e2e:coverage` — all <!-- count:actions -->210<!-- /count --> actions, no credentials |
| Tool surface checks | `pnpm run check:docs` (doc counts) · `pnpm run schema:snapshot` (refresh schema fixture) |
| Coverage | `pnpm run test:coverage` |
| Lint / format | `pnpm run lint` (Biome) · `pnpm run format` |
| Inspect MCP server | `pnpm run inspect` |

## Architecture

```
src/index.ts      entry: McpServer (@modelcontextprotocol/server v2, serveStdio), dispatchTool
src/bin.ts        CLI entry (build/bin.js): `auth …` → auth-cli.ts, else → index.ts
src/container.ts  composition root (tsyringe): configureContainer(auth, owner, repo)
src/env.ts, cli.ts config; CLI flags override env vars
src/domain/       types, zod schemas, errors, events, value objects — imports nothing outward
src/services/     business logic; ProjectManagementService = facade of per-feature getters
src/infrastructure/  github/ (Octokit), tools/ (MCP tool defs), mcp/ (dispatch),
                  http/ + events/ (webhooks, SSE), agent/ (registry), cache, persistence,
                  resilience, observability, logger, secrets
```

- Dependency direction: `infrastructure` → `services` → `domain`. Never the reverse.
- `index.ts` resolves its components from the container and constructs none by
  hand. Tool executors are the documented exception (ADR-006): they
  self-construct per call and never call `di.resolve`. See
  `src/infrastructure/tools/CLAUDE.md`.
- Only compound tools are listed over MCP. Granular tools stay registered as
  internal contracts.

## Configuration (summary — full list in `docs/CONFIGURATION.md`)

- Required: `GITHUB_OWNER`, `GITHUB_REPO`. `GITHUB_TOKEN` is **not** required —
  a six-step credential chain resolves auth (see `src/infrastructure/github/auth/CLAUDE.md`).
- Read config and secrets through `getSecret(name)` in `env.ts`. It checks
  `$SECRETS_DIR/<NAME>` before the env and reads fresh each time (rotation).
  Never read `process.env.GITHUB_TOKEN` or pass raw token strings.
- Startup validation runs on the *resolved* config, not on raw `process.env`.
  A token from a file or a CLI flag otherwise failed validation before the
  resolver ran.
- AI tools are optional. They need at least one provider key (see `src/services/ai/CLAUDE.md`).

## Cross-cutting rules

- **ESM extensions:** source omits `.js` in imports; `postbuild` runs
  `scripts/fix-imports.js` to add them. Never ship raw `tsc` output.
- **`isolatedModules` is ON.** Use `import type` / `export type` for every
  type-only import, including types of **decorated constructor params**
  (`emitDecoratorMetadata` references them at runtime). `tsc` elides a wrong
  value import; `tsx`/esbuild emit it and fail to resolve at runtime.
- **zod 4** (`^4.6.7`): `z.record(z.string(), v)` needs the key schema;
  `ZodError.errors` → `.issues`; `.nonstrict()` is gone (objects strip by
  default). Never add `zod-to-json-schema` — it returns `{type:'object'}` with
  no properties for zod 4, silently.
- **Pinned pair:** `@ai-sdk/provider` (exact `4.0.41`, a direct dependency for
  types only) and `@ai-sdk/google-vertex` (exact) move together. Exactly one
  copy of `@ai-sdk/provider` may exist (`pnpm why @ai-sdk/provider`). An
  undeclared import compiles under npm and fails under pnpm.
- **Logs are redacted.** `redactSecrets()` strips secret-shaped keys and
  `redactSecretPatterns()` strips credential-shaped values (`ghp_`,
  `github_pat_`, JWT, Bearer, `sk-`, `AIza`, PEM). Log through
  `infrastructure/logger`, never `console.*` to stdout — stdout carries
  JSON-RPC only.
- **Doc counts are checked.** The `<!-- count:… -->` markers in this file,
  `README.md`, `docs/TOOLS.md` and `docs/architecture.md` must match the
  registry (`pnpm run check:docs`, CI). Change them only together with the
  tool surface.

<!-- project-manual:end -->

<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **mcp-github-project-manager** (13683 symbols, 31596 relationships, 671 execution flows).

> Index stale? Run `node .gitnexus/run.cjs analyze --index-only` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? Bootstrap with `npx`, `bunx`, or `pnpm dlx` — e.g. `bunx gitnexus@latest analyze` (npm 11 npx crash; #1939).

## Always Do

- **MUST run impact before editing.** Use `impact({target: "symbolName", direction: "upstream"})` or `node .gitnexus/run.cjs impact "symbolName" --direction upstream --repo .`; report callers, processes, and risk. Never substitute grep for graph analysis.
- **MUST analyze graph changes before committing.** Use `detect_changes({scope: "all"})` (MCP) or `node .gitnexus/run.cjs detect-changes --scope all --repo .` (CLI fallback). `partial: true` or `truncated: true` is not a clean check — a zero means unseen, not unaffected; re-run it. For regression review: `detect_changes({scope: "compare", base_ref: "main"})` or `node .gitnexus/run.cjs detect-changes --scope compare --base-ref "main" --repo .`.
- MUST warn on HIGH/CRITICAL `risk` pre-edit; never use `riskSharedAxes` to waive a HIGH/CRITICAL `risk` warning. Compare File/symbol: MCP File omits axes; Graph-RAG expands File.
- **MUST treat `risk: UNKNOWN` as unresolved, not as low.** An empty caller set is not evidence the symbol is unused — it can also mean the callers are not resolvable by the index (plain-object property access, dynamic dispatch, cross-language calls). `impact` pairs `UNKNOWN` with a `riskNote` saying so. Confirm with a text search before treating the symbol as safe to change or delete; do not proceed on the strength of a zero.
- **MUST use `query({search_query: "concept"})` for concepts/flows, `context({name: "symbolName"})` for a named symbol, or `impact` for blast radius, on read-only callers, dependencies, imports, or execution flow.** Graph first; text search only for empty/`UNKNOWN`/literals.
- For security review, `explain({target: "fileOrSymbol"})` lists taint findings (source→sink flows; needs `analyze --pdg`).

## Never Do

- NEVER edit a function, class, or method before MCP/CLI impact analysis.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis, and never read `UNKNOWN` as an all-clear — it means the walk could not answer, which is the one verdict that requires confirming by other means.
- NEVER rename symbols with find-and-replace — use `rename` which understands the call graph.
- NEVER commit before MCP/CLI graph change analysis.

## Resources

| Resource | Use for |
| --- | --- |
| `gitnexus://repo/mcp-github-project-manager/context` | Codebase overview, check index freshness |
| `gitnexus://repo/mcp-github-project-manager/clusters` | All functional areas |
| `gitnexus://repo/mcp-github-project-manager/processes` | All execution flows |
| `gitnexus://repo/mcp-github-project-manager/process/{name}` | Step-by-step execution trace |

## CLI

| Task | Read this skill file |
| --- | --- |
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus-exploring/SKILL.md` |
| Blast radius / "What breaks if I change X?" | `.claude/skills/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?" | `.claude/skills/gitnexus-debugging/SKILL.md` |
| Rename / extract / split / refactor | `.claude/skills/gitnexus-refactoring/SKILL.md` |
| Tools, resources, schema reference | `.claude/skills/gitnexus-guide/SKILL.md` |
| Index, status, clean, wiki CLI commands | `.claude/skills/gitnexus-cli/SKILL.md` |

<!-- gitnexus:end -->


<!-- BEGIN BEADS INTEGRATION v:1 profile:minimal hash:970c3bf2 -->
## Beads Issue Tracker

This project uses **bd (beads)** for issue tracking. Run `bd prime` to see full workflow context and commands.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim  # Claim work
bd close <id>         # Complete work
```

### Rules

- Use `bd` for ALL task tracking — do NOT use TodoWrite, TaskCreate, or markdown TODO lists
- Run `bd prime` for detailed command reference and session close protocol
- Use `bd remember` for persistent knowledge — do NOT use MEMORY.md files

**Architecture in one line:** issues live in a local Dolt DB; sync uses `refs/dolt/data` on your git remote; `.beads/issues.jsonl` is a passive export. See https://github.com/gastownhall/beads/blob/main/docs/SYNC_CONCEPTS.md for details and anti-patterns.

## Agent Context Profiles

The managed Beads block is task-tracking guidance, not permission to override repository, user, or orchestrator instructions.

- **Conservative (default)**: Use `bd` for task tracking. Do not run git commits, git pushes, or Dolt remote sync unless explicitly asked. At handoff, report changed files, validation, and suggested next commands.
- **Minimal**: Keep tool instruction files as pointers to `bd prime`; use the same conservative git policy unless active instructions say otherwise.
- **Team-maintainer**: Only when the repository explicitly opts in, agents may close beads, run quality gates, commit, and push as part of session close. A current "do not commit" or "do not push" instruction still wins.

## Session Completion

This protocol applies when ending a Beads implementation workflow. It is subordinate to explicit user, repository, and orchestrator instructions.

1. **File issues for remaining work** - Create beads for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **Handle git/sync by active profile**:
   ```bash
   # Conservative/minimal/default: report status and proposed commands; wait for approval.
   git status

   # Team-maintainer opt-in only, unless current instructions forbid it:
   git pull --rebase
   bd dolt push
   git push
   git status
   ```
5. **Hand off** - Summarize changes, validation, issue status, and any blocked sync/commit/push step

**Critical rules:**
- Explicit user or orchestrator instructions override this Beads block.
- Do not commit or push without clear authority from the active profile or the current user request.
- If a required sync or push is blocked, stop and report the exact command and error.
<!-- END BEADS INTEGRATION -->
