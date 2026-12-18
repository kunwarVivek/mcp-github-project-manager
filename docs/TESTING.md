# Testing Guide

This document covers the test suite layout, how to run tests, and the tests that
are intentionally skipped (with their justifications).

The project uses **Vitest 5**. There is no `jest.config.*` and no `ts-jest` in the
tree any more — do not reintroduce them. See
[ADR-004](adr/004-biome-replacing-eslint.md) for the toolchain migration, and
[testing-guide.md](testing-guide.md) for the AI-feature-specific guide.

## Test Suite Overview

| Category | Description | Location |
|----------|-------------|----------|
| Unit tests | Individual components in isolation | `src/__tests__/unit/` |
| Integration tests | Service-layer interactions and wiring | `src/__tests__/integration/` |
| E2E tests | Full MCP server over stdio, tool suites | `src/__tests__/e2e/` |

Every test lives under `src/__tests__/**`; the former root `tests/` tree was merged
into it and no longer exists (see [ADR-012](adr/012-test-tree-consolidation.md)).
`vitest.config.ts` (`test.include`) picks up only that tree:

```ts
include: [
  "src/__tests__/**/*.test.ts",
  "src/__tests__/**/*.spec.ts",
  "src/__tests__/**/*.e2e.ts",
]
```

> New tests belong under `src/__tests__/`. Do not recreate a root `tests/` directory.

For the current pass/fail/skip totals, run the suite — the numbers change with
every commit and a stale count in a doc is worse than no count:

```bash
npm test        # or: pnpm test
```

## Running Tests

Every script works with **both** npm and pnpm (`npm run X` ≡ `pnpm run X`).

### Run All Tests

```bash
npm test
# or
pnpm test
```

### Run a Subset

Vitest filters by **positional path pattern**, not by a `--testPathPattern` flag
(Vitest rejects Jest-only CLI options outright with `CACError: Unknown option`):

```bash
# Everything under src/__tests__/unit/
npm test -- unit

# Everything under src/__tests__/integration/
npm test -- integration

# Everything under src/__tests__/e2e/
npm test -- e2e

# One file, by name fragment
npm test -- stdio-transport

# Exclude a subtree
npm test -- --exclude='**/e2e/**'
```

### Watch Mode

```bash
npm run test:watch
```

### Coverage

```bash
npm run test:coverage
```

Coverage thresholds are enforced by vitest thresholds in `vitest.config.ts` (v8
provider, over `src/**`); see CI for the current gate.

### E2E

```bash
npm run test:e2e        # vitest run e2e
npm run test:e2e:tools  # vitest run tools
```

### Live-API regression: the seed

The seed (`scripts/seed/`) is the only suite that runs against the real GitHub
API. It drives the built server through MCP, asserts the product's intent (the
roles' journeys and the invariants), uses a scratch repository and cleans up
after itself. The vitest e2e suites above never touch the network.

```bash
GITHUB_TOKEN=$(gh auth token) pnpm run seed:smoke            # ~product spine, cheap
GITHUB_TOKEN=$(gh auth token) pnpm run seed                  # full tier (~4,500 of the 5,000 points/hour)
SEED_TRANSPORT=http pnpm run seed:smoke                      # against a running server over Streamable HTTP
GITHUB_TOKEN=$(gh auth token) docker compose --profile seed run --rm seed
```

The whole platform in docker (server with remote MCP, events/SSE, webhooks,
dashboard API and UI, AG-UI and A2A, plus the seed over Streamable HTTP):

```bash
export EVENTS_AUTH_TOKEN=$(openssl rand -hex 32) WEBHOOK_SECRET=$(openssl rand -hex 32)
export A2A_PROJECT_ID=PVT_...        # any Projects v2 node id the token can read
GITHUB_TOKEN=$(gh auth token) docker compose --profile platform up --build \
  --abort-on-container-exit --exit-code-from seed-remote seed-remote
```

Journeys run as parallel lanes (`--concurrency N` / `SEED_CONCURRENCY`, default
3). A journey declares `dependsOn` (other journeys) and `serial: true` when it
changes global state (the team stale policy, an exact fleet-wide listing); a
serial journey runs alone. `.github/workflows/seed-nightly.yml` runs the smoke
tier nightly (and any tier on demand) and uploads the report; its required
secrets are `SEED_GITHUB_TOKEN`, `SEED_GITHUB_OWNER` and `SEED_GITHUB_REPO`. See
[scripts/seed/README.md](../scripts/seed/README.md) for tiers, journeys,
artifacts and `sweep`.

### The E2E runner

```bash
npm run e2e                          # every e2e suite
npm run e2e -- --suite github        # one suite (github, workflows,
                                     # agents, platform, pipeline, basic,
                                     # protocol, stdio, server)
npm run e2e -- --json /tmp/e2e.json  # machine-readable summary
```

The runner uses the project's own Vitest binary and filters suites by
POSITIONAL pattern. Vitest 5 rejects Jest-only flags, so `--testPathPattern`
is not an option here (it dies with `CACError: Unknown option`).

### The action sweep - every action, no credentials

```bash
npm run test:e2e:sweep     # drives every action of every public tool (see TOOLS.md for the counts)
npm run test:e2e:coverage  # renders the matrix and gates on it
```

The tool e2e suites need live GitHub credentials and skip without them, so
without the sweep most of the MCP surface is never executed. The sweep calls
every action of every public tool through the real dispatch path with the
GitHub API stubbed, and fails when an action is advertised but not routed, or
crashes on a missing argument instead of reporting one. CI runs it.

### AI-only Tests

```bash
npm run test:ai          # vitest run unit/services/ai/ ai-tools issue-intelligence-tools ai_generate.
npm run test:ai:watch
npm run test:ai:coverage
```

### Core Tests (everything except the AI suites)

```bash
npm run test:core
```

## Real credentials

No vitest suite needs credentials: every e2e file runs against nock fakes or a
spawned server with fake values. Real GitHub behaviour is covered by the seed
(see "Live-API regression: the seed").

## Test Structure

```
src/__tests__/
├── e2e/                           # End-to-end tests
│   ├── mcp-protocol-compliance.e2e.ts   # Spawns a real server process
│   ├── mcp-server-integration.e2e.ts    # Spawns a real server process
│   ├── stdio-transport.e2e.ts           # Spawns a real server process
│   ├── stdout-purity.e2e.ts             # Asserts stdout carries no stray output
│   └── tools/                           # Tool-level E2E suites
│       ├── github-project-tools.e2e.ts
│       ├── tool-integration-workflows.e2e.ts
│       ├── platform-validation.e2e.ts
│       ├── agent-orchestration.e2e.ts
│       ├── basic-validation.e2e.ts
│       └── full-pipeline.e2e.ts
├── integration/                   # Service integration tests
│   ├── facade-wiring.test.ts
│   ├── facade-domain-entities.integration.test.ts
│   ├── domain-entities.integration.test.ts
│   └── persistence-and-events.test.ts
├── unit/                          # Unit tests
│   ├── agent/                     # Agent orchestration
│   ├── context/                   # Context generator tests
│   ├── domain/                    # Domain model tests
│   ├── infrastructure/            # Infrastructure tests
│   ├── services/                  # Service tests
│   └── validation/                # Validator tests
├── infrastructure/                # Infrastructure tests (tools registry/schema, …)
├── services/                      # Service-level tests
├── tools/                         # Tool-level tests
├── helpers/                       # Shared fakes (FakeGitHub, InMemoryAgentStore, aiFakes, …)
└── e2e/setup.ts                   # Global setup (loaded through setupFiles)
```

## Test Requirements

### For All Tests

- Node.js 22.15+ (26 is the supported target)
- Dependencies installed (`npm install` or `pnpm install`)
- A successful build for the E2E suites that spawn a server process
  (`npm run build`)

### For E2E Tests (stdio transport)

`stdio-transport.e2e.ts` and `mcp-protocol-compliance.e2e.ts` spawn a real
server process and talk to it over stdio. They require:

- A successful build (`npm run build`)
- No port conflicts
- A generous timeout — the default is 10 s, raised per-suite where needed

### For GitHub API Tests

- A valid `GITHUB_TOKEN` with repo permissions
- `GITHUB_OWNER` set to your username or organization
- `GITHUB_REPO` set to a test repository

## Troubleshooting

### Tests Time Out

E2E tests have extended timeouts because they spawn real processes. To raise the
global timeout:

```bash
npm test -- --testTimeout=60000
```

### Server Build Not Found

```
Error: Server build not found. Run `npm run build` first.
```

Solution: run `npm run build` before the E2E tests.

### The Run Never Ends

E2E suites that spawn processes can leave handles open. Vitest rejects Jest's
`--forceExit` and `--detectOpenHandles`; to find what keeps the process alive use
the `hanging-process` reporter:

```bash
npm test -- --reporter=hanging-process
```

### Mocking Traps (Vitest 5)

- A mock that the code under test calls with `new` must be a `function`, not an
  arrow — `mockImplementation(() => ({}))` fails with "is not a constructor".
- A `beforeEach(() => x.mockReset())` with an *implicit* return hands the mock
  back to Vitest, which treats a returned function as a teardown callback and
  calls it. Always use a block body: `beforeEach(() => { x.mockReset(); })`.

## Related Documentation

- [testing-guide.md](testing-guide.md) — testing guide for AI-powered features
- [e2e-testing-guide.md](e2e-testing-guide.md) — E2E tool testing
- [API.md](API.md) — service and infrastructure API reference
- [CONTRIBUTING.md](../CONTRIBUTING.md) — the full quality gate

## Production Release Verification

Before a production release, verify:

1. **Build succeeds**: `npm run build`
2. **Typecheck passes**: `npm run typecheck`
3. **Lint passes**: `npm run lint` (Biome — must exit 0)
4. **Tests pass**: `npm test` reports 0 failures
5. **Docs and lockfiles agree**: `npm run check:docs` (tool/action counts in README, TOOLS.md, architecture.md, AGENTS.md vs the registry) and `npm run check:lockfiles`
6. **Skipped tests documented**: every skipped suite has a justification (this file)

The gate runs in that order, and CI runs it on Node 22.x, 24.x and 26.x under **both**
npm and pnpm.
