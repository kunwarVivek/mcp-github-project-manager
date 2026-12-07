# Seed

A domain-wise seed that drives the real product (`node build/bin.js`) over stdio with
`@modelcontextprotocol/client` against the real GitHub API, on the scratch repo
`kunwarVivek/mcp-gpm-e2e-scratch`. It builds a realistic enterprise scenario, then runs
role journeys that check product intent. It doubles as the backend regression E2E and is
never shipped to npm.

## Run locally

```bash
pnpm run build                       # the seed spawns build/bin.js
pnpm run seed:smoke                  # tier smoke (<= ~400 GraphQL points)
pnpm run seed                        # tier full  (<= ~3,000 GraphQL points)
pnpm exec tsx scripts/seed/cli.ts run --tier smoke --domains preflight
```

Auth: `GITHUB_TOKEN` is passed to the server when set; otherwise the server's own credential
chain resolves one (the `gh` CLI on a dev machine). Target override: `SEED_GITHUB_OWNER`,
`SEED_GITHUB_REPO` (passed to the server as `GITHUB_OWNER` / `GITHUB_REPO`).

## Commands

```
cli.ts run     [--tier smoke|full] [--domains a,b] [--server-cmd "<cmd>"]
cli.ts journey [--run-id <id>|latest]      run journeys against a finished run's manifest
cli.ts cleanup [--run-id <id>|latest]      replay cleanup specs, newest entity first
cli.ts report  [--run-id <id>|latest]      re-render report.md
```

Exit codes: `0` all green, `1` a domain, journey or cleanup failed, `2` usage or preflight
error (bad `--tier`, unknown domain, missing `build/bin.js`, unknown run id).
Logs go to stderr; a human summary prints at the end.

## Tiers

- `smoke`: small, CI-able, <= ~400 GraphQL points.
- `full`: every domain and journey (strict PRD-to-done loop, claims, policy, surfaces), <= ~3,500 GraphQL points (a run measured ~850).

Each domain declares an estimate per tier. Before it runs, the budget guard aborts it when
fewer than `estimate + 300` points remain. GraphQL remaining is read with `gh api rate_limit`
when `gh` exists (the product's `system/health_check` reports only the REST core bucket);
otherwise the product's REST figure is the fallback. Points per domain are before/after
readings, so they are approximate when domains run in the same wave.

## Run ids and data

A run id is a UTC timestamp (`20261207-101500`). All data is additive and tagged with the label
`seed:<runId>` plus an entry in the manifest. `.seed/latest` holds the newest run id.

## Artifacts

`.seed/runs/<runId>/` (gitignored):

- `manifest.json`: entities created (with their cleanup specs) and `shared` ids passed between domains
- `calls.jsonl`: one record per tool call (`ts, domain, tool, action, ms, bytes, isError, errorCode`)
- `summary.json`: per-domain and per-journey results, budget, cleanup outcome
- `report.md`: domains, journeys, failed steps, budget, error codes, 10 largest responses

## Out-of-band fixtures

The strict review gate needs a PR that closes the issue, which the product cannot open: the seed
creates branches, one committed file and PRs through the GitHub REST API (`runtime/github.ts`),
tags them with the run id and records a cleanup (PRs closed through `manage_prs`, branches deleted
with a `restCleanup` entry). The `surfaces` journey starts a sibling server on a free loopback
port with webhooks, `/mcp` and AG-UI enabled, and its own `CACHE_DIRECTORY`.

## Cleanup

`cleanup` replays each entity's `cleanup` spec in reverse creation order. A target that is
already gone (not found, already closed or deleted) counts as done, so reruns are safe.
Anything that could not be cleaned is listed in the output and in `report.md`, and the exit
code is `1`.

## Docker

```bash
docker build --target seed -t gpm-seed .
docker run --rm -e GITHUB_TOKEN -v "$PWD/.seed:/app/.seed" gpm-seed run --tier smoke
```

`GITHUB_TOKEN` is required in Docker (no `gh` CLI). The mounted `.seed` directory must be
writable by uid 10001. The entrypoint is `npx tsx scripts/seed/cli.ts`.

## Adding a domain or journey

Create `domains/<name>.ts` (`export const domain = defineDomain({...})`) or
`journeys/<role>-<name>.ts` (`export const journey = defineJourney({...})`) and list it in
`registry.ts`, the only place domains and journeys are registered.
