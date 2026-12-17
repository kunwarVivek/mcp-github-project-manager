# Seed

A domain-wise seed that drives the real product (`node build/bin.js`) over stdio with
`@modelcontextprotocol/client` against the real GitHub API, on the scratch repo
`kunwarVivek/mcp-gpm-e2e-scratch`. It builds a realistic enterprise scenario, then runs
role journeys that check product intent. It doubles as the backend regression E2E and is
never shipped to npm.

## Run locally

```bash
pnpm run build                       # the seed spawns build/bin.js
pnpm run seed:smoke                  # tier smoke
pnpm run seed                        # tier full
pnpm exec tsx scripts/seed/cli.ts run --tier smoke --domains preflight
```

Auth: `GITHUB_TOKEN` is passed to the server when set; otherwise the server's own credential
chain resolves one (the `gh` CLI on a dev machine). Target override: `SEED_GITHUB_OWNER`,
`SEED_GITHUB_REPO` (passed to the server as `GITHUB_OWNER` / `GITHUB_REPO`).

## Commands

```
cli.ts run     [--tier smoke|full] [--domains a,b] [--keep] [--server-cmd "<cmd>"] [--transport stdio|http] [--concurrency N]
cli.ts journey [--run-id <id>|latest] [--journeys a,b]   run journeys against a finished run's manifest
cli.ts cleanup [--run-id <id>|latest]      replay cleanup specs, newest entity first
cli.ts sweep   [--older-than 24h] [--apply] [--owner o] [--repo r]
cli.ts report  [--run-id <id>|latest]      re-render report.md
```

Exit codes: `0` all green, `1` a domain, journey or cleanup failed (also: a journey that is skipped
or recorded no steps and was not left out by `--domains` / `--journeys` / its tier, or anything
left after cleanup), `2` usage or preflight error (bad `--tier`, unknown domain, missing
`build/bin.js`, unknown run id). Logs go to stderr; a human summary prints at the end.

## Tiers

- `smoke`: small, CI-able; domain estimates sum to ~350 GraphQL points.
- `full`: every domain and journey (strict PRD-to-done loop, claims, policy, surfaces). Domains
  measured ~290 points in the last full run (journeys were never measured; each is guarded at an
  estimate of 60 unless it declares `estimatePoints`). Allow ~1,000 points of headroom.

Action coverage: a full run lists the actions the server publishes (`tools/list`) and compares them
with `calls.jsonl`. An action that no domain or journey called fails the run (a refusal counts as
called). The only exemptions are entries of `UNCALLABLE` in `runtime/coverage.ts`, each with a
reason; an entry whose action is called after all, or no longer exists, fails too. The gate applies
when every domain and journey ran and passed (not with `--domains`); otherwise `report.md` lists
the gap without failing the run. The gate is AI-aware: the actions of the server's AI-spending tools
(`AI_SPENDING_TOOL_NAMES`, the set the budget gate uses) that a `SEED_AI=off` run did not call are
reported as `not covered: ai-off` and never fail it, and journeys that skipped every step as `ai-off`
do not drop the gate for the rest; with a model (`fake`, `claude-cli`, `provider`) they must be called.

Each domain and journey declares an estimate (domains: ~1.5x the measured figure). Before it runs,
the budget guard aborts it when fewer than `estimate + 300` points remain. GraphQL remaining is
read with `gh api rate_limit` when `gh` exists (the product's `system/health_check` reports only
the REST core bucket); otherwise the product's REST figure is the fallback. Points are accumulated
across readings, so an hourly window reset during the run is detected (reset timestamp changed or
`remaining` went up), counted correctly and flagged in `report.md`. Points per unit are
approximate when units overlap. REST core and secondary limits are not tracked.

The guard also runs inside a journey: before each step the remaining points are read again, and
below 150 (half the reserve) the journey stops, its remaining steps recorded as failed. A unit that
spent more than its estimate is flagged `above its estimate` in `report.md` (the estimate is stale;
it is not a failure).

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

`run` cleans up after itself, in a `finally`, on SIGINT/SIGTERM and after a crash of the run,
unless `--keep`. `cleanup` replays the same thing for a finished run: each entity's `cleanup` spec
in reverse creation order. A target that is already gone (not found, already closed or deleted)
counts as done, so reruns are safe. A dead server is restarted once to finish the cleanup.

From the signal on, the client refuses every call that is not cleanup's before it is sent
(`SeedToolError` with code `closing`; `client.startClosing()`, shared by the scoped views and the
siblings), so a journey lane still running cannot write after cleanup has put back what it
changed. A call already on the wire is not recalled. Cleanup after a signal is bounded by
`SEED_SIGNAL_CLEANUP_MS` (default 60 s); in Docker keep `SEED_STOP_GRACE_PERIOD` longer.

Every manifest entity needs a way out: a product `cleanup` call, a `restCleanup` (REST `DELETE`;
`manage_labels` has no delete, so a recorded `label` gets `DELETE /repos/{o}/{r}/labels/{name}`
automatically), a `policyRestore` (a `team-policy` guard, below), or `cascade: "project"`
(project items and status updates die with their project; set automatically for kinds
`project-item` and `status-update`, and settled once every project is cleaned). `skippedNoSpec`
must be 0: anything left (failed call, no spec, cascade whose project is still there) is listed in
the output and `report.md` and the exit code is `1`.

### Team policy guards

The team policy is shared state on the registry branch, so a run killed while it holds a knob
leaves the knob for every later run. A journey that turns one (`ops-policy`, `insight-catalogue`,
`crash-resume`, `insight-preventive`, `review-gate`) opens a guard first (`guardPolicy`, over the
`system policy` report it just read) and writes only through `setPolicy`, which records the
fields in the run's `team-policy` entity BEFORE it sends the `update_policy`: per dotted field path
(`workLoop.requireReview`, `stale.perRole.engineer`, `insights.thresholds.<key>`) the values the
seed wrote (`set`) and the value before the first write (`prior`; `null` is no override).
`guard.restore` and cleanup put `prior` back only in a field that still holds a value in `set`:
a field someone else changed since stays as it is (logged), and a field already at `prior` needs
no write. For a field a journey flips both ways (a gate) that rule cannot tell the seed's value
from a team's, so it restores unless the field is already at `prior`.

Preflight then replays the guards that earlier runs left unreleased: the manifests under
`.seed/runs` for the same repository, newest first, each guard with the same field-wise rule and
marked cleaned in its own manifest. A failed replay fails preflight, so no later domain runs: the
policy is shared state and a run must not start over a guard it could not settle. Then it resets
what no manifest explains (`seedPolicyOverrides`, also run by `sweep`), recognised by values only
the seed sets: the 0.0001-day thresholds, `claimWithoutProgressMinutes` 0.02, an engineer stale
limit of 0.25 or 2.8. The thresholds a team may set itself (`throughputBaselineDays`,
`throughputMinBaselinePerWeek`, `rateLimitLowFraction`, seeded as 1) are reset only beside one of
the others.

Write-ahead: call `manifest.intend({ domain, kind, tag })` before a create call and pass the same
`tag` to the `manifest.record(...)` after it (`manifest.abandon(...)` when the call failed). An
intent still open after a crash is an entity with no id on file; cleanup reports it and `sweep`
finds it by its run tag.

## Sweep

`sweep` finds what a crashed or SIGKILLed run (or the `src/__tests__/e2e` suites) left WITHOUT a
manifest, older than `--older-than` (default `24h`; `30m`, `7d`, `0m` for everything):

- projects titled `... [YYYYMMDD-HHMMSS]` or named `E2E Agent Project`, `E2E Product Project`,
  `E2E View Project`, `E2E Converge`, `G13 live`, `G13b legacy`, `Updated Test Project`,
  `Platform Test Project`;
- open issues carrying a stale `seed:<runId>` label or titled `... [<runId>]` (an earlier cleanup
  may have deleted the label), open PRs whose title ends `[<runId>]`, `seed/<runId>-*` branches,
  agents named `*-<runId>`, and the stale `seed:<runId>` labels;
- milestones titled `... [<runId>]`, open or closed. Milestones are repo-wide: an old run's
  milestone due soon becomes the nearest-due release of every later run's briefs;
- with `--older-than 0m` only, the seed's team policy overrides (`seedPolicyOverrides`). They carry
  no age, and a run still going holds them, so any other cutoff leaves them alone.

It prints a table (kind, id, title, age) and deletes nothing. `--apply` removes through the product
where an action exists (`dryRun` first for projects, agents and milestones), otherwise through REST.
Anything that does not match a pattern is never touched.

## Journeys

`j.step(title, fn, { critical: true })`: when a critical step fails, every later step of that
journey is recorded `blocked` and not run (no assertions on half-built state). `j.skip(title,
"ai-off")` records a step that does not apply without AI; it is shown in `report.md` and counts
neither green nor red (a journey whose every step is skipped is an excluded skip). A journey that
records no steps fails. `preflight` records the mode in `ctx.shared` key `preflight.aiMode`
(`off|fake|claude-cli|provider`); it is printed in `report.md`.

### AI tier (`SEED_AI`)

`SEED_AI` (or the mode recorded by the run being resumed) picks how the server gets a model:

| Mode | The server uses | Needs |
|---|---|---|
| `off` (default) | no model; AI journeys record an `ai-off` skip | nothing |
| `fake` | `scripts/seed/fake-llm`, an OpenAI-compatible stub with deterministic answers per prompt kind | nothing (in-process, or `SEED_FAKE_LLM_URL`) |
| `claude-cli` | the Claude Code CLI on the subscription (`SEED_AI_CLAUDE_MODEL`, default `haiku`) | the `seed-ai` image / a logged-in `claude` |
| `provider` | whatever `AI_*` / `*_API_KEY` the environment carries | real keys |

The seed sets the server's per-role `AI_*_PROVIDER/BASE_URL/API_KEY/MODEL` (and the embedding
model) itself (`runtime/ai-mode.ts`); preflight then requires `system doctor` to report no AI
finding above info. The stub deliberately invents labels, issues, milestones and invalid task
dependencies and bills tokens (`ceil(chars/4)`), so the journeys can assert that the product
discards what is not real, repairs plans (`meta.degraded` with a reason) and meters spend to the
token. Those stub-specific assertions run only in `fake`; other modes assert the invariants.
Run it alone with `npx tsx scripts/seed/fake-llm/main.ts [port] [host]` (default 4010) and point
the seed at it with `SEED_FAKE_LLM_URL`; over `--transport http` the server is not the seed's to
configure, so give it the `AI_*` env (compose: the `fake-llm` service in the `platform` profile)
and the seed `SEED_FAKE_LLM_URL`.

AI journeys: `pm-prd-to-tasks` (smoke, full), `pm-triage`, `pm-planning-ai`, `admin-ai` and
`ai-coverage` (full; `admin-ai` is serial because it reads the stub's global counters, `ai-coverage`
because its "nothing was created" checks read the repository's newest issue). `ai-coverage` calls the
remaining AI actions (`add_feature`, `analyze_complexity`, `expand_task`, `create_traceability_matrix`,
`enrich_issue_sections`, `find_related`, `triage_all`, `assess_risk`, `generate_roadmap`,
`plan_project_roadmap`, `generate_visualization`) and, against the stub, asserts that every one of
its prompts got its own answer (no `generic(...)` kind) and that no answer was schema-invalid.

`pm-prd-to-tasks` writes its plan with `materialize_tasks`, which is built to be sent again. When GitHub
fails part of that write on its own side (an internal GraphQL error that has no status, or a 5xx; the
dependents of a task that was not created fail with it), the journey has already recorded what the call
did write for cleanup, sends the call the outcome offers once, logs that it did, and judges both calls
together: every task is an issue exactly once, every blocked-by edge is written once, there is no second
milestone or sprint. Any other failure still fails the step.

Journeys run as parallel lanes (`runtime/lanes.ts`): a journey starts once the journeys it
`dependsOn` have passed, up to `--concurrency` (`SEED_CONCURRENCY`, default 3) at a time, and the
report lists them in registry order (fan-out, then fan-in). `serial: true` marks a journey that
changes global state other lanes observe; it runs alone, after the ready parallel ones.
Serial today: `insight-catalogue` (the `agent_stale` row lowers the team-wide engineer stale
limit), `ops-policy` (`update_policy`) and `orchestrator-fleet` (exact fleet-wide listings). The
agents domain reclaims with `namePattern` set to the run id, so only this run's agents are touched.

## Client

`SeedClient.start({ env })` overlays the server env; an `undefined` value removes the variable
(e.g. drop `ANTHROPIC_API_KEY`). `client.kill()` SIGKILLs the server (a crash);
`client.restart()` starts a new one on a fresh empty `CACHE_DIRECTORY` (all scoped views follow),
so a test can prove state is recovered from GitHub alone. `client.call/invoke(tool, args, {
timeoutMs })` overrides the SDK's 60 s request timeout.

A server child has 60 s (`startTimeoutMs`) to answer `initialize`; `restart()` and `sibling()`
inherit it. A child that is alive but silent for that long is started once more, with a
`[seed] server start stalled` line in the log: a start asks nothing of the product, and a host
short of memory (a small Docker VM) is the usual reason. A second silence is a `SeedStartError`
naming the server and the host's load and free memory; a child that exits or cannot be spawned is
one too, and is never repeated. A step that fails this way says nothing about the behaviour it
checks: look at the host first.

## Docker

```bash
docker build --target seed -t gpm-seed .
docker run --rm -e GITHUB_TOKEN -v "$PWD/.seed:/app/.seed" gpm-seed run --tier smoke
```

`GITHUB_TOKEN` is required in Docker (no `gh` CLI). The mounted `.seed` directory must be
writable by uid 10001. The entrypoint is `node --import tsx scripts/seed/cli.ts` (no `npx`: it
swallows SIGTERM). Compose forwards `SEED_SIGNAL_CLEANUP_MS` (60000) and gives the container
`SEED_STOP_GRACE_PERIOD` (90s) to finish that cleanup: raise the two together.

### Whole platform and Streamable HTTP

`--transport http` (or `SEED_TRANSPORT=http`) drives a RUNNING server over Streamable HTTP
(`SEED_MCP_URL`, default `http://127.0.0.1:3001/mcp`; bearer `SEED_MCP_TOKEN`, else
`EVENTS_AUTH_TOKEN`, else `$SECRETS_DIR/EVENTS_AUTH_TOKEN`). The server's own configuration
applies (owner, repo, policy, reclaim); `client.kill()` only drops the connection and
`client.restart()` reconnects. `client.sibling(env)` still spawns a local stdio server for the
checks that need their own configuration, so `build/bin.js` must exist next to the seed.

```bash
export EVENTS_AUTH_TOKEN=$(openssl rand -hex 32) WEBHOOK_SECRET=$(openssl rand -hex 32)
export A2A_PROJECT_ID=PVT_...       # the A2A surface needs a Projects v2 pool and refuses to start without
GITHUB_TOKEN=$(gh auth token) docker compose --profile platform up --build \
  --abort-on-container-exit --exit-code-from seed-remote seed-remote
```

The `platform` service enables every surface (remote MCP, events/SSE, webhooks, dashboard API and
UI, AG-UI, A2A); `seed-remote` starts once it is healthy. `.github/workflows/seed-nightly.yml`
runs the smoke tier nightly over stdio and then over this platform profile (repository secrets
`SEED_GITHUB_TOKEN`, `SEED_GITHUB_OWNER`, `SEED_GITHUB_REPO`) and uploads `.seed/runs/`.

## Adding a domain or journey

Create `domains/<name>.ts` (`export const domain = defineDomain({...})`) or
`journeys/<role>-<name>.ts` (`export const journey = defineJourney({...})`) and list it in
`registry.ts`, the only place domains and journeys are registered.
