# Contributing to GitHub Project Manager MCP

First off, thank you for considering contributing to GitHub Project Manager MCP! It's people like you that make it a great tool for everyone.

## Code of Conduct

This project and everyone participating in it is governed by our Code of Conduct. By participating, you are expected to uphold this code. Please report unacceptable behavior to project maintainers.

## How Can I Contribute?

### Reporting Bugs

Before creating bug reports, please check the existing issues as you might find out that you don't need to create one. When you are creating a bug report, please include as many details as possible:

* Use a clear and descriptive title
* Describe the exact steps which reproduce the problem
* Provide specific examples to demonstrate the steps
* Describe the behavior you observed after following the steps
* Explain which behavior you expected to see instead and why
* Include any error messages or logs

### Suggesting Enhancements

If you have a suggestion for a new feature or enhancement:

* Use a clear and descriptive title
* Provide a step-by-step description of the suggested enhancement
* Provide specific examples to demonstrate the steps
* Describe the current behavior and explain which behavior you expected to see instead
* Explain why this enhancement would be useful

### Pull Requests

* Fill in the required template
* Do not include issue numbers in the PR title
* Follow the TypeScript styleguide
* Include thoughtfully-worded, well-structured tests
* Document new code
* End all files with a newline

## Development Process

1. Fork the repo
2. Create a new branch from `main`
3. Claim or open a working issue in beads (`bd`) — see [Task Management](#task-management--bd-beads)
4. Make your changes
5. Run the full quality gate (build → typecheck → lint → test)
6. Push to your fork and submit a pull request

### Setup Development Environment

```bash
# Clone your fork
git clone https://github.com/your-username/mcp-github-project-manager.git

# Install dependencies (npm or pnpm — both supported)
npm install        # or: pnpm install

# Build the project
npm run build      # or: pnpm run build

# Run tests
npm test           # or: pnpm test
```

### Package manager

**Use whichever you already have** — the project supports both, and every
script in `package.json` is package-manager agnostic.

| | npm | pnpm |
|---|---|---|
| Install | `npm install` | `pnpm install` |
| Reproducible install | `npm ci` | `pnpm install --frozen-lockfile` |
| Run a script | `npm run <script>` | `pnpm run <script>` |
| Lockfile | `package-lock.json` | `pnpm-lock.yaml` |

Both lockfiles are committed and must stay in sync. When you change
dependencies, update both:

```bash
npm install --package-lock-only   # refresh package-lock.json
pnpm import                       # regenerate pnpm-lock.yaml from it
```

Requirements: **Node 26** (the supported target — see `.node-version`; the
floor is 22.15) and pnpm **>= 10** if you use pnpm. The package manager is
deliberately *not* pinned in `package.json`, so nobody is forced onto a
particular version.

### The Quality Gate

Every change must pass the full gate, in this order:

```bash
npm run build        # tsc → postbuild (fix .js extensions) → chmod
npm run typecheck    # src + examples, then src + tests
npm run lint         # Biome; must exit 0
npm test             # Vitest 5
```

CI runs the same gate on **Node 22.x, 24.x and 26.x under both npm and pnpm**. The
npm/pnpm matrix is deliberate: it is what catches a dependency that only
resolves under one of them (for example a package imported directly that is
only present as a hoisted transitive under npm).

CI also runs these repository checks; run them locally when you touch
dependencies or the tool surface:

```bash
npm run check:lockfiles   # package-lock.json and pnpm-lock.yaml resolve the same direct dependencies
npm run check:docs        # tool/action counts in README, docs and package.json match the ToolRegistry
```

`check:docs` reads the counts from `<!-- count:tools -->N<!-- /count -->` and
`<!-- count:actions -->N<!-- /count -->` marker spans; update the marker values
when the number of tools or actions changes. CI additionally runs
`npm audit --audit-level=high` and CodeQL (`.github/workflows/codeql.yml`), and
the release workflow attaches a CycloneDX SBOM to each GitHub release.

Toolchain notes:

- **TypeScript 7** with `isolatedModules: true`. A type re-exported as a value
  is an error — use `export type` / `import type`, including for decorated
  constructor parameters.
- **Vitest 5**, not Jest. Vitest rejects Jest-only CLI flags
  (`--testPathPattern`) with `CACError: Unknown option`; filter with a
  positional pattern (`npm test -- unit`) and exclude with
  `--exclude='**/tests/x/**'`.
- **Biome 2.5** for lint *and* format — there is no ESLint and no Prettier in
  this project. `npm run format` writes changes; `npm run lint` checks.
- Source imports omit the `.js` extension; the `postbuild` script adds it.
  Never ship raw `tsc` output — always `npm run build`.

### Task Management — `bd` (beads)

Task tracking for this repo lives in **beads**, a local Dolt-backed issue
database driven by the `bd` CLI — not in GitHub Issues and not in a markdown
TODO list.

```bash
bd ready                     # issues with no unresolved blockers
bd show <id>                 # full detail, including dependencies
bd update <id> --claim       # claim the work
bd close <id>                # complete it
```

Issue ids look like `mcp-github-project-manager-hb8.15`. The tracker lives in a
local Dolt DB; `.beads/issues.jsonl` is a passive export, not the source of
truth. Do not push or sync without explicit instruction.

See [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md) for the full
conventions, and [ADR-002](docs/adr/002-beads-as-working-tracker.md) for why
beads is the working tracker while GitHub Issues stays the external reporting
surface.

### Code Traversal and Audits — GitNexus

This repository is indexed by **GitNexus**, which gives a call-graph view of
the code for questions grep cannot answer.

```bash
# Refresh the index after structural changes
node .gitnexus/run.cjs analyze --index-only
```

Skills live under `.agents/skills/gitnexus-*/SKILL.md`:

| Skill | Use it for |
|---|---|
| `gitnexus-exploring` | "How does X work?" — architecture and execution flow |
| `gitnexus-impact-analysis` | "What breaks if I change X?" — blast radius before editing |
| `gitnexus-debugging` | "Why is X failing?" — trace an error to its source |
| `gitnexus-refactoring` | rename, extract, split, move — safely |
| `gitnexus-guide` | the tool and graph schema reference |
| `gitnexus-cli` | index / status / wiki commands |

Two rules matter before you commit:

1. **Run impact analysis before editing a symbol.** An empty caller set is
   *not* proof a symbol is unused — confirm with a text search before deleting
   or renaming anything.
2. **Analyze graph changes before committing.** A zero result with
   `partial: true` or `truncated: true` means "not seen", not "unaffected".

### Releasing

The **Release** workflow (`.github/workflows/release.yml`) is the single
publisher: one run builds, typechecks and tests the tagged commit, checks that
`CHANGELOG.md` has a section for the version, publishes to npm and creates the
GitHub release, so npm and GitHub always carry the same version. npm trusts
that workflow through **Trusted Publishing (OIDC)**: no npm token is stored,
and every version carries a provenance attestation. The trust link is
configured on the package (`npm trust list mcp-github-project-manager`); if
`release.yml` is ever renamed, the link must be recreated with
`npm trust github --file <new-name>.yml --repo kunwarVivek/mcp-github-project-manager --allow-publish`.

**Bump the version from GitHub (recommended)**

1. Go to **Actions → Bump Version → Run workflow**
2. Choose `patch` / `minor` / `major`
3. The workflow bumps `package.json` + `package-lock.json`, moves the
   `[Unreleased]` CHANGELOG body into the new version section, commits, tags
   `vX.Y.Z`, pushes, and dispatches **Release** on the new tag (a tag pushed
   by a workflow's own token never triggers another workflow by itself)
4. **Release** verifies the tag matches `package.json`, builds, typechecks,
   tests, publishes to npm and creates the GitHub release

**Release from your machine — one command for npm and GitHub**

```bash
npm run release                  # asks: patch / minor / major / X.Y.Z
npm run release -- minor --yes   # non-interactive
```

Write the release notes under `## [Unreleased]` in `CHANGELOG.md` first. The
command checks that the tree is clean and `main` matches `origin/main`, that the
version is free on npm and as a tag, and that `[Unreleased]` has content. It
runs build, typecheck, lint and tests, bumps `package.json` +
`package-lock.json`, turns `[Unreleased]` into the version section, commits,
tags and pushes. It then **waits for the Release workflow** and verifies that
the version is installable from npm and that the GitHub release exists; it
exits non-zero, with the re-run command, if either is missing.

Do **not** run `npm publish` yourself, and do not add a script named
`publish`: npm runs a `publish` script automatically during `npm publish`,
so it would fire inside the Release workflow.

**Build only**

```bash
npm run build        # tsc → postbuild (fix .js extensions) → chmod
npm run typecheck    # src + examples, then src + tests
npm run lint         # Biome; must exit 0
npm test             # Vitest
```

### Styleguides

#### Git Commit Messages

* Use the present tense ("Add feature" not "Added feature")
* Use the imperative mood ("Move cursor to..." not "Moves cursor to...")
* Limit the first line to 72 characters or less
* Reference issues and pull requests liberally after the first line

#### TypeScript Styleguide

* Use 2 spaces for indentation
* Use camelCase for variables and functions
* Use PascalCase for classes and interfaces
* Use meaningful variable names
* Add types for all function parameters and return values
* Document public APIs using JSDoc comments

#### Documentation Styleguide

* Use [Markdown](https://guides.github.com/features/mastering-markdown/)
* Reference functions and classes in backticks: \`functionName()\`
* Include code examples when relevant
* Keep documentation up to date with code changes

## Project Structure

```
src/
  domain/          — Types, zod schemas, errors, domain events, value objects, rule functions (no entity classes)
  services/        — Business logic
    a2a/           — A2A task pool mapping
    agent/         — Agent orchestration services
    ai/            — AI provider services
    briefs/        — Role briefs
    context/       — Context generation
    dashboard/     — Dashboard state
    feature/       — Feature lifecycle services
    history/       — Project history and trends
    insights/      — Insight detection and delivery
    ops/           — Action policy, doctor, setup readiness
    project/       — Default project resolution
    utils/         — Shared utilities
    validation/    — Context quality validation
  infrastructure/  — External integrations
    a2a/           — A2A adapter
    agent/         — Agent registry stores
    dashboard/     — Dashboard API
    events/        — Webhooks + event store
    github/        — GitHub API repositories
    health/        — Health checks and doctor
    history/       — Registry-branch history and calibration stores
    http/          — The one HTTP listener and its routes
    idempotency/   — idempotencyKey replay
    insights/      — Insight state and push baseline stores
    lifecycle/     — Graceful shutdown
    logger/        — Structured logging
    mcp/           — Tool dispatch, MCP resources, prompts, response/error shaping
    observability/ — Correlation context, tracing, audit log
    ops/           — Setup-readiness, audit-summary and doctor services
    resilience/    — Circuit breaker, AI resilience policy
    secrets/       — Layered secret resolution
    tools/         — MCP tool definitions
      compound/    — The <!-- count:tools -->21<!-- /count --> public compound tool schemas + executors
      schemas/     — Role and sprint/roadmap schemas
  container.ts     — DI configuration (tsyringe)
  index.ts         — MCP server entry point
  env.ts           — Configuration + secret resolution + startup validation
  cli.ts           — Command-line flag parsing
  __tests__/       — Test tree
docs/              — Documentation
```

### Architecture Notes

- **Dependency Injection**: Uses `tsyringe` for IoC. `container.ts` registers the repository factory, services, and infrastructure.
- **Compound Tool API**: <!-- count:tools -->21<!-- /count --> compound tools (<!-- count:actions -->210<!-- /count --> actions) are what MCP clients see. Each compound tool is built from per-action specs (`schema.ts` and `executor.ts` under `src/infrastructure/tools/compound/tools/<tool>/`) that route `action` values to the service layer; there is no granular tool layer. See [docs/TOOLS.md](docs/TOOLS.md).
- **MCP v2**: the server runs on `@modelcontextprotocol/server` v2. Arguments are validated against the declared `inputSchema` before the handler runs, and a tool that runs and fails returns `{ content, isError: true }` — JSON-RPC errors are reserved for protocol faults. See [ADR-003](docs/adr/003-mcp-sdk-v2-migration.md).
- **Test Structure**: Tests live in `src/__tests__/` (unit, integration, E2E; see [ADR-012](docs/adr/012-test-tree-consolidation.md)). `npm test` runs everything; `npm run test:e2e:tools` runs the tool-level E2E suites.

## Testing

* Write tests for all new features and bug fixes
* Run the full quality gate (build → typecheck → lint → test) before submitting a PR
* Follow the existing testing patterns and conventions
* Include both positive and negative test cases
* New test files go under `src/__tests__/` with a `.test.ts` suffix

See [docs/TESTING.md](docs/TESTING.md) for the suite layout and
[docs/testing-guide.md](docs/testing-guide.md) for AI-feature specifics.

## Additional Notes

### Issue and Pull Request Labels

* `bug`: Something isn't working
* `enhancement`: New feature or request
* `documentation`: Improvements or additions to documentation
* `good first issue`: Good for newcomers
* `help wanted`: Extra attention is needed
* `question`: Further information is requested

### Where to Work

Working issues for this repo live in **beads** (`bd`), not in GitHub Issues —
see [Task Management](#task-management--bd-beads) above. GitHub Issues remains
the surface for externally reported bugs.

## Recognition

Contributors who make significant and valuable contributions will be granted commit access to the project.