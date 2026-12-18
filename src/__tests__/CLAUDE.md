# src/__tests__ — Vitest 5 suite

All tests live here (ADR-012); there is no root `tests/`. `vitest.config.ts`
includes `**/*.test.ts`, `*.spec.ts`, `*.e2e.ts`.

## Where a test goes

- Unit: `unit/<mirror of the src path>/Name.test.ts`
  (e.g. `unit/infrastructure/github/auth/resolveGitHubAuth.test.ts`). Agent
  tests are in `unit/agent/`. Do not add new tests at the `src/__tests__/` root
  or in the legacy flat `services/` / `tools/` folders.
- E2E: `e2e/**/*.e2e.ts`; tool tests in `e2e/tools/`.
- Integration: `integration/`.

## Running

- Filter by positional pattern: `pnpm vitest run ai-services`. Exclude with
  `--exclude='**/e2e/**'`. **Never** `--testPathPattern` /
  `--testPathIgnorePatterns` — Vitest 5 exits with `CACError: Unknown option`.
- `test:coverage` excludes e2e. Thresholds: lines 67, functions 71,
  branches 56, statements 66.
- E2E suites run against nock fakes or a spawned server with fake values; none
  needs credentials. The real GitHub API is covered only by the seed
  (`scripts/seed/`, `pnpm run seed:smoke`).

## Setup that applies to every file

- `setupFiles`: `reflect-metadata` + `e2e/setup.ts`. That setup calls
  `nock.disableNetConnect()` for **every** test file, cleans interceptors per
  test, and warns on unused mocks.
- A test that starts a loopback HTTP server must call
  `nock.enableNetConnect(<loopback matcher>)`, or `127.0.0.1` requests fail.
- `clearMocks: true`, `restoreMocks: false`, `testTimeout: 10000`.

## Helpers — use them, do not hand-roll

| Need | Helper |
|------|--------|
| Agent registry with CAS / 409 / interleaved writers | `helpers/FakeGitHub.ts` |
| Agent registry without CAS | `helpers/InMemoryAgentStore.ts` |
| The project board the claim path reads and writes (pool pages with cursors, item fields, rejected writes, held pool reads, the `label:` project filter and a search index that lags the board: `freezeSearchIndex`) | `helpers/BoardFake.ts` |
| The order and the critical-path time of the GitHub requests of one call, on a fake clock (a filtered pool page is `pool filtered`) | `helpers/RequestLedger.ts` (wraps a factory; `sent()`, `one(label)`, `failNext`) |
| The GitHub a task plan is written to (issues found by label, labels GitHub silently drops, milestones, sprints, board items, blockers, sub-issue links; every write a `vi.fn` to fail or count, so a re-run can be driven against what the first call left) | `helpers/MaterializationGitHub.ts` (`materializationGitHub()`) |
| AI models | `helpers/aiFakes.ts` |
| `gh` CLI | `helpers/fakeGhRunner.ts` |
| GitHub auth | `helpers/githubAuth.ts` |
| Typed Octokit mocks | `helpers/mockTypes.ts` (`asOctokit`) |
| Spawned stdio server | `e2e/utils/StdioServer.ts` — waits on the banner and each response, line-parses stdout, awaited `stop()`, hermetic env. No raw `spawn`, no fixed sleeps; timeouts are hang caps only |
| Action catalog / published counts | `e2e/utils/action-catalog.ts` (`PUBLISHED_SURFACE`) |

## Mock traps

- Use `function`, not an arrow, wherever the code under test calls `new`:
  `mockImplementation(() => ({...}))` fails with "is not a constructor".
- `beforeEach(() => x.mockReset())` with an implicit return hands the mock to
  Vitest as a teardown callback. Always use a block body.
