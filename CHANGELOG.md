# Changelog

All notable changes to the MCP GitHub Project Manager will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

No unreleased changes.

## [7.0.0] - 2026-12-18

### Breaking
- `submit_work_product` moved from `agent_manage` to `agent_work` (no alias), so a worker's whole loop fits the `worker` preset. Role prompts and next actions now name only tools inside the role's preset.
- `manage_sprints` delete of an unknown sprint, an unknown status update, draft or existing label, and an invalid `update_policy` patch now answer a typed refusal (`SPRINT_NOT_FOUND`, `STATUS_UPDATE_NOT_FOUND`, `DRAFT_NOT_FOUND`, `LABEL_EXISTS`, `POLICY_INVALID`) with a hint instead of a protocol error.
- `manage_issues` create/update no longer drop unknown labels silently: the outcome is `ok:false` `LABEL_NOT_FOUND` with the written issue in `data`, one `failures[]` entry per missing label and a `manage_labels.create` next action.
- github.com only: issue types, sub-issues and blocking dependencies are native, for personal and organization repositories alike (ADR-023). The label emulation (`blocked-by:#N`, `type:*`) is removed for reads and writes, a GraphQL schema error now surfaces instead of falling back, and dependency/issue-type results no longer carry `source`. Setting an unknown issue type is refused with `UNKNOWN_ISSUE_TYPE` and the repository's available types.
- `manage_milestones` update that closes a milestone with open items is refused with `MILESTONE_HAS_OPEN_ITEMS` unless `confirm: true`; `dryRun: true` previews it.
- `ai_analyze` caps candidate and batch sizes at 200 and grounds suggestions in the repository (its labels, its 200 most recent issues).
- `agent_manage.set_budget` is restricted to the orchestrator role and the local stdio operator. `register`'s `budgetTokens` applies only to a new identity and is capped by `AGENT_REGISTER_BUDGET_CAP_TOKENS`; re-registering keeps the spend.
- Every next call an insight, brief or prompt gives a role names a tool in that role's preset. The `pm` and `orchestrator` presets add `manage_prs` (and `agent_manage` for pm), the `orchestrator` preset adds `analytics` so an orchestrator agent can read its capacity, assignment-plan, scorecard, critical-path, bottleneck, ETA and policy briefs; `exec` stays lean, adding only `manage_prs`, and its budget and blocker calls go through `analytics` (`exec_summary`, `critical_path`, `bottlenecks`) and `insights`. Insights carry per-role calls: `budget_burn_risk` reaches the worker with `agent_work.get_my_state` while the orchestrator and em get the budget calls. Release readiness and the critical path no longer link single issues through `manage_issues`.
- Issues report `status` as `open` or `closed`, the same words the `manage_issues` list filter and update take, instead of `active`; AI triage proposes only those two.
- Milestones report `status` as `open` or `closed`, the same words the `manage_milestones` list filter and `state` take, instead of `active`; a closed milestone is never `isOverdue`.
- `manage_issues reprioritize_sub_issue` returns `{issue}` (the parent), the only issue GitHub's payload carries.
- `health_check` no longer reports a cache section; enhanced tasks return `enhancedAcceptanceCriteria` as `{criteria: [...]}`.
- Removed `AUTO_DEPENDENCY_DETECTION` (dependency validation always runs) and the credential-gated real-API vitest suites with their `test:e2e:*:real` and tier scripts: the seed is the one real-API regression suite.
- Insight ack, snooze and first-seen state is kept per project (`insights/<projectKey>/state.json`; the old shared file seeds it once on upgrade), so `insights.unsnooze` takes `projectId` (or the default `PROJECT_ID`).
- `MCP_DENY_ACTIONS` entries naming an unknown tool or action stop the server at startup instead of being ignored (`a2a.send_message` / `a2a.cancel_task` are valid).
- `agent_work.get_task_context` and `checkout_task` with `strategy: "ai"` go through the AI budget gate (unless `AGENT_AI_CONTEXT=false`); a remote caller may need to pass `agentId`.
- `agent_manage.deregister` is refused `DEBITS_UNSETTLED` while the removed agents have unpaid AI debits that cannot be settled.
- Removed `DEFAULT_COMPLEXITY_THRESHOLD` (it was never applied).

### Security
- A2A `SendMessage` / `CancelTask` obey `MCP_READ_ONLY` and `MCP_DENY_ACTIONS` and are audited. An unauthenticated remote MCP caller is the `anonymous` principal, never the stdio operator; OAuth JWTs without `sub` are rejected. The same-origin shortcut applies only to hosts the server answers to (loopback, `HTTP_HOST`, the public URLs). `WEBHOOK_SECRET` is re-read per delivery, so a rotated `SECRETS_DIR` file takes effect without a restart. `copy_from_template` into a foreign `targetOwner` is refused `PROJECT_NOT_ALLOWED`.
- MCP resources (`github://agents`, `github://attention/*`, project, sprint and milestone resources) honour the connection's tool preset and the remote-principal ownership rule: a remote caller sees only its own agents and digests.
- The `claude` and `codex` CLI providers run with an allow-listed environment; `GITHUB_TOKEN`, `GH_TOKEN`, other providers' keys and `SECRETS_DIR` are no longer passed to the child.
- `GITHUB_REPO_ALLOWLIST` also applies to calls that address a foreign repository by node id.
- The dashboard UI is served with a strict Content-Security-Policy (`script-src 'self'`, `frame-ancestors 'none'`); every HTTP response sends `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`, and non-UI responses default to `Cache-Control: no-store`.
- The budget gate binds the calling agent server-side, reserves in-flight spend so concurrent calls cannot overrun a hard stop, and fails closed (`BudgetUnverified`, `AgentIdRequired`) when the registry cannot be read.
- Webhook signatures are verified over the raw request bytes. Only failed deliveries (bad signature, wrong content type, oversize, unparseable body) count against the per-IP limit, which answers 429 before the HMAC once exceeded; valid deliveries are never throttled. A signed delivery whose payload the server cannot use is acknowledged `200 {skipped}` and never counts, so GitHub's delivery IP cannot be rate-limited by events the server ignores.
- Tokens spent by an AI call that throws or times out are debited to the agent's budget, and an AI-spending call from a remote principal that has no registered agent is refused with `AgentIdRequired` (next call: `agent_work.register`).
- In read-only mode and for deny-listed actions, every write answers `PolicyDenied` before its arguments are validated.
- `register` always writes an explicit budget for a root agent, capped by `AGENT_REGISTER_BUDGET_CAP_TOKENS`, so omitting `budgetTokens` no longer yields the uncapped default.
- **Per-principal budget.** A remote principal's AI calls are refused `PRINCIPAL_BUDGET_EXHAUSTED` once all its agents, deregistered ones included, have spent `PRINCIPAL_BUDGET_TOKENS` (default 4 × `AGENT_REGISTER_BUDGET_CAP_TOKENS`) in the budget period, and registering a new identity beyond `PRINCIPAL_MAX_AGENTS` (default 10) live agents is refused `PRINCIPAL_AGENT_LIMIT`. Orchestrator principals and local stdio are exempt. Registering fresh identities no longer yields fresh budgets.
- **Projects are owner-fenced.** A `projectId` (or `manage_project` `owner`/`org`) owned outside `GITHUB_OWNER` and the owners in `GITHUB_REPO_ALLOWLIST` is refused `PROJECT_NOT_ALLOWED` on MCP tools, the dashboard API and the AG-UI stream (HTTP 403). Project lists (`manage_project.list`, `github://projects`, the dashboard switcher) leave such projects out and mark the page `truncated`; `github://projects` now answers `{items, truncated, omittedOutsideFence?}` instead of a bare array, counting the fenced-out projects without naming them; `system.doctor` warns when `PROJECT_ID` or `A2A_PROJECT_ID` is outside the fence.
- **Dashboard writes need a write scope.** With OAuth, insight ack, snooze and unsnooze require `DASHBOARD_WRITE_SCOPE` (default `dashboard:write`); a token without it gets 403 `INSUFFICIENT_SCOPE` with an RFC 6750 challenge and nothing is written. The shared `EVENTS_AUTH_TOKEN` keeps write access.

### Changed
- Faster `checkout_task` and `release_task`: the task claim and the agent's current task are now saved in one registry commit instead of two, roughly halving their latency. A crash or GitHub failure mid-way can no longer leave a claim without the matching agent record (or the reverse).
- `checkout_task` and `release_task` save one more sequential request when the server has not written the registry for 30 s (the first call after an idle minute, the common case for real agents): the registry's head and both of its files are read in one request instead of a ref read followed by two file reads, about 0.2–0.3 s less. The commit is made on exactly the head those files were read from; a registry file above 512,000 bytes is still read the way it was, and so is the first claim of a repository, which has no claims file yet.
- `checkout_task` on a board it has read before no longer waits for the project's pages one after the other: the pages go out together (each checked against the cursor of the page before it, so the pool is the one a sequential read returns), and the board's field ids load beside the registry commit (`checkout_task`) or the board item read (`release_task`) instead of after them. A claim on a board of 100+ items waits for one page instead of one per 50 items.
- `checkout_task` with `labels` reads the project's items through GitHub's project filter first (any of the labels): one small page, which GitHub answers faster than a page of the whole board, however big the board is. The filter's selection trails the board by a second or two, so every task it returns is still judged on its live data, and the whole board is read whenever the filtered read holds no task to claim: a task labelled a moment ago is never reported as missing. A label the filter cannot take literally (a quote, a comma, `*`) reads the whole board as before.
- The agent loop is built on one board writer and a claim state machine in the domain; `TaskCheckoutService` is a facade over claim pool, lifecycle, review workflow and stale reaper. Board fields are read by name, so `agent_claimed_by` is never dropped on wide boards.
- Sprint `add_issues` / `assign_items` warn when the sprint is over capacity; milestone progress counts real items; merge blockers come from one rule shared by PR tools, briefs and insights.
- AI: SDK retries are off and calls are not retried on 4xx, an open circuit or sampling; a timeout cancels the call; each provider has its own breaker with failover; embeddings and every remaining AI call site are metered. Task dependencies from the model are kept and validated (unknown ids and cycles refused) instead of guessed from keywords. `materialize_tasks` pages past 1,000 issues and repairs partial runs (`repaired`): a re-run gives a task an earlier call created the board item, PRD link, milestone, sprint and labels it still lacks, and writes nothing for what it already has.
- Shutdown finishes within `SHUTDOWN_DEADLINE_MS` (default 10 s); a second signal exits at once. Event retention runs hourly, reads skip out-of-range files and dedupe survives restarts. Event subscriptions honour `expiresAt` and are capped at 50 per client (`SUBSCRIPTION_LIMIT`); the stream carries `agent.heartbeat` (at most one per agent per minute) and `agent.deregistered`.
- Basic examples use the public tool surface over MCP instead of internal services; `check:docs` checks count markers in every tracked Markdown file.
- Removed dead internals: the granular tool layer (the `ai_generate` executors now live in the tool, without their duplicate schemas), the resource cache and state-sync stack, domain entity classes and their events, the event-bus history, the template engine (ADR-005 superseded, ADR-006 amended). Calling the retired `create_roadmap` returns the generic unknown-tool answer.
- The exec cockpit's burn and runs-out date come from the recorded daily digest series (linear estimate as a captioned fallback); the daily history refreshes today's line when it changed instead of freezing at its first write.
- Removed stale planning artefacts (`.planning/`, `thoughts/`, `GRAPH_REPORT.md`, superseded gap and review docs), unused Jest-codemod and test-client scripts, and API reference pages for operations that are not public tools.
- **Stack.** Node 26 (Active LTS) is the supported target and the Docker base image (`node:26-slim`); the `engines` floor stays `>=22.15.0` and CI tests 22, 24 and 26. MCP SDK 2.5.0, `ai` 7.1.7 with the matching `@ai-sdk/*` providers (`@ai-sdk/google-vertex` 5.0.163 with `@ai-sdk/provider` 4.0.41), `jose` 6.3.1, Biome 2.6.11, Vite 8.4.4.

### Added
- `manage_sprints add_issues` and `assign_items` take an optional `capacity` (points, or items when nothing is estimated) to judge the sprint against; without it the guard uses the average of recent finished sprints, so a project with no finished sprint is never warned.
- **Decision-first briefs.** `analytics` gains `exec_summary`, `standup`, `capacity`, `assignment_plan`, `agent_scorecards`, `trends`, `backlog_health`, `prd_funnel`, `critical_path` and `bottlenecks`. Sprint health groups open work by state and blocked work by root cause and carries the sprint goal; release readiness reports scope, CI and review gates.
- **Preventive insights.** `agent_stale_soon`, `claim_at_risk`, `review_sla_forecast`, `release_unlikely` and `scope_creep` (the last two carry a decision with options, owner and decide-by), `single_point_of_failure`, and four backlog-hygiene insights. One cause shows once with the insights it folds. Acks expire after `insights.ackTtlHours` (default 168) or the caller's `ttlHours`. The insight push is on by default every 5 minutes when `PROJECT_ID` is set and announces `high` and above (`INSIGHT_PUSH_MIN_SEVERITY`).
- **Project history.** A daily digest per project is recorded on the registry branch (`HISTORY_DIGEST_INTERVAL_MS`, default 1 h, `0` off); trends and deltas read it.
- **Stable agent identity.** `register` resumes the same agent (budget and claims kept) after a restart and refuses a second live process using the same name with `AGENT_KEY_IN_USE`; `get_my_state` finds an agent by `name`. `agent_work.withdraw_submission` takes a submission back from review. Policy `workLoop.reviewerRoleRequired` refuses verdicts from non-reviewers (`NOT_A_REVIEWER`). `agent_manage.reclaim_stale` takes `namePattern`. Every board status change stamps a `Status Entered At` field.
- **Operator setup.** `system.setup_readiness` and `system.audit_summary`; CLI `mcp-github-project-manager doctor [--json]` and `init` (prints the client config, writes nothing).
- **Dashboard.** Role briefs plus task, milestone, insight, agent, policy, setup, audit-summary and project views; each role and a Platform view have their own address (`#/exec`, `#/ops`, `#/agents/<id>`, `#/tasks/<n>`, `#/milestones/<n>`, `#/insights/<id>`). Viewers can acknowledge and snooze insights, the only dashboard write, audited under the viewer.
- **Seed (real-API regression).** Runs clean up in a `finally` and on signals; `sweep` removes manifest-less leftovers; slipping fixtures judge exec/PM decisions; every action is called. Journeys cover surfaces parity (every dashboard endpoint, writes and same-truth with MCP), read-only/deny-list/allow-list policy, the insight catalogue and lifecycle, preventive insights, role briefs (exec, pm, em/orchestrator, ops), typed refusals and guards, crash-resume, a cross-process claim race, budget hard stops, the review gate and history trends. AI tier `SEED_AI=off|fake|claude-cli|provider` with a deterministic fake LLM covers PRD-to-tasks, triage, AI planning and AI spend. Journeys run in parallel lanes (`--concurrency`, `dependsOn`, `serial`).
- **Seed gates.** A full run fails when a published action is never called (explicit allow-list with reasons; AI actions are exempt only when the AI tier is off). The `ops-actions` journey covers GitHub Actions runs (dispatch, list, logs, cancel), event subscribe and replay, project automations, branch-protection removal preview and the fleet reads. Journeys stop when the rate-limit budget drops below the floor, and units that overspend their estimate are flagged. `registry-latency` measures checkout/release p50/p95 and asserts one registry commit per call; reports carry a journey-metrics table. The insight catalogue covers every insight type with a fixture, a role-preset check and a clearing check (`unpaid_debit_pending` is skipped with its reason); surfaces parity checks the `/ui` shell, deep links, assets and refusals. The `ai-coverage` journey calls every remaining AI action with intent assertions (previews write nothing, applies write what was previewed, traceability links stay closed, invented items are discarded), and the fake LLM answers every prompt kind.
- **Charts.** Velocity (committed vs completed per sprint) on the PM, EM and Exec pages; a day-by-day sprint burndown with scope additions marked; cycle-time distribution with p50/p85 for the team and per agent. Each chart has a text summary, a data table and an honest empty state. Served as briefs `velocity_chart`, `burndown_chart` and `cycle_time_chart` on `/api/v1/briefs/{name}` (`lastN`, `sprintId`, `agentId`, `days`).
- **PM and EM decisions.** The PM page previews the sprint plan (what goes in, capacity fit, what is left out and why, the call to apply it). The status update draft shows what changed since the last posted update (status move, shipped, slipped, new and resolved risks) and carries it in the send-ready body. The EM page shows the expected finish of each in-flight item and per agent from recent cycle times, and the team's policy limits against measured actuals, breached first. The Platform page shows the effective insight thresholds with the team's overrides marked. Agents get the same briefs over MCP: `analytics.inflight_etas` and `analytics.policy_vs_actual`, and `status_draft` carries the delta. `sprint_velocity`, `sprint_burndown` and `cycle_time` compute from the same functions as the dashboard charts; burndown `totalScope` is the scope at sprint start, with later additions counted as added scope.
- **Project switcher.** The dashboard header switches projects; the selected project is part of the URL (`#/exec?project=<id>`) and scopes every read and the ack/snooze writes. The Exec page adds a release-gates panel, shows "Unconfirmed" instead of Ready or Not ready when the read was incomplete, and no longer repeats decisions in its risk list.
- **Progress notifications.** A tool call that sends `_meta.progressToken` receives `notifications/progress` (at most four a second, strictly increasing) from long bulk writes: `materialize_tasks`, `triage_all`, bulk enrichment and roadmap apply. Clients that reset their timeout on progress no longer time out on them. `GITHUB_REQUEST_TRACE=1` writes one stderr line per GitHub request with its latency, to read off the round trips of a slow call.
- **Whole platform in Docker.** Compose profile `platform` runs every surface (remote MCP, events/SSE, webhooks, dashboard API and UI, A2A) and `seed-remote` runs the seed against it over Streamable HTTP (`SEED_TRANSPORT=http`). A nightly workflow (`seed-nightly.yml`) runs the smoke tier against a scratch repository.
- **Dashboard API detail.** Tasks carry `statusEnteredAt`; `/agents/{id}/activity` pages an agent's events; task detail lists review verdicts; `/milestones/{n}` groups items by state with milestone-scoped blocked chains and scope change; `/policy` shows the repository allow-list and the review SLA; `/review-queue` orders work waiting for review by SLA risk with rework counts and PR merge blockers.
- **Role pages.** Exec, PM, EM, Orchestrator and Reviewer pages open on their own verdict and the decisions waiting for that role, forecasts before reactive alerts, with grouped evidence and acknowledge/snooze in place; agent, task, milestone and insight detail pages and the Platform page follow the same verdict-first layout.
- **More AI inputs.** `generate_tasks` takes raw `prdContent` (refused with `INVALID_PRD_SOURCE` when combined with or missing a stored PRD) plus `teamSkills` and `targetComplexity`; `draft_prd` takes `industryContext` and `includeResearch`; `get_next_task` takes `capacity` (hours) and packs ready work into it with `sprintFit`.
- `system doctor` and `init` list the owner's open projects with the `PROJECT_ID` line to set.
- **Tunable insight thresholds.** `system.update_policy` accepts `insights.thresholds`, a per-key override of the team's insight thresholds (`null` restores a default, an unknown key is refused with `POLICY_INVALID`); `system.policy` and `GET /api/v1/policy` show the effective values and which are overridden. The review SLA follows the team's `reviewQueueHours`.
- **Calibrated estimates.** `agent_work.complete_task` takes `actualPoints`; estimate-vs-actual records persist on the registry branch, and AI capacity, sprint composition and task estimates apply the calibrated factor and report it (`calibration: {factor, samples}`, or a caveat below the sample threshold).
- **Exact rework.** Rework counts for in-review items come from a cached, budgeted comment scan instead of the 10 newest comments; scorecards add `reworkRate` and `meanCyclesToApprove`, and partial counts are marked `approximate`.
- **Subscription AI through your local CLI.** `AI_<ROLE>_PROVIDER=claude-cli` runs a role's AI calls through `claude -p`, and `codex-cli` through `codex exec --json`, on your own Claude or Codex subscription: no API key and no model required. Explicit opt-in only (never auto-detected). Structured answers are validated with one repair retry; usage is metered from what the CLI reports; a missing, logged-out or out-of-quota CLI fails with a typed `AI_UNAVAILABLE` / `AI_CALL_FAILED` and a fix hint (`claude /login`, `claude setup-token`, `codex login`). New settings: `CLAUDE_CLI_PATH`, `CODEX_CLI_PATH`, `AI_CLI_TIMEOUT_MS`, `AI_CLI_MAX_CONCURRENCY`; `CLAUDE_CODE_OAUTH_TOKEN` is forwarded to the CLI for headless hosts. See [CONFIGURATION](docs/CONFIGURATION.md#subscription-ai-through-a-local-cli-claude-cli-codex-cli).
- `system doctor` lists each local AI CLI on `PATH` with its version and login state, and flags one that is installed but not selected.
- **Docker:** compose forwards the operator controls (`GITHUB_REPO_ALLOWLIST`, `MCP_READ_ONLY`, `MCP_DENY_ACTIONS`, `MCP_TOOL_PRESET`, audit, reclaim, insight push, `OTEL_*`) and every AI provider setting on every server profile; the events and remote profiles take the same HTTP and OAuth settings. New opt-in image targets `ai-cli` and `seed-ai` bundle the Claude Code and Codex CLIs (compose profile `ai`, `SEED_TARGET=seed-ai`); pass `CLAUDE_CODE_OAUTH_TOKEN` as a secret file.
- `system doctor` gives the right AI advice for API keys, local CLIs, MCP sampling and containers (it no longer says AI "will fail" when a CLI or sampling can serve), and checks the repository allow-list.
- A worker's attention digest is per agent: `github://attention/worker/{agentId}`. The preventive push publishes `insight.resolved` when an insight stops firing.
- **Release notes gate.** Release readiness gains a `notes` gate: `missing_notes` when the milestone's release (matched by tag or name, else the newest draft) has no body or does not exist; `unknown`, and the verdict `unknown`, when releases cannot be read.
- **Commitment drift.** `milestone_health` reports `originalDueOn`, `slipDelta7d`, `scopeAddedSinceBaseline` and `scopeBaselineDay` from the daily history; the Milestone panel shows "slipped N days in the last 7 days" and "scope +M since <date>".
- **Submitter liveness.** A heartbeat from a submitter whose work awaits review counts as liveness; `get_my_state` `review` adds `silentMinutes` and `submitterSilent`; the `review_submitter_silent` insight (em, orchestrator) flags a submitter silent past its role's stale limit; a rejected task's rework hold returns to the pool when its author is silent past that limit.
- The Exec page shows the status update draft; the dashboard token prompt explains how to get a token for the server's auth mode (and names the write scope under OAuth); the README quick start is authenticate → `init` → `doctor` → register the client.

### Fixed
- Agent loop: a verdict or reclaim whose registry commit landed despite an error is no longer reported as refused; `submit_for_review` racing a release answers `NOT_TASK_OWNER` and is undone cleanly; a PR closed unmerged is refused `PR_CLOSED`; closing references to another repository's issue do not link; a Copilot task whose PR closes unmerged returns to the pool; `smart_assign` honours rework holds; the review queue offers only submitted work; a taskless heartbeat no longer marks an agent `working`.
- Budgets: parked unpaid debits count against hard stops and the principal ceiling; an unregistered remote agent is refused instead of admitted uncharged.
- GitHub client: a non-idempotent write answered 5xx reports `GITHUB_OUTCOME_UNKNOWN`; `retry-after` is kept on rate-limit errors and a far rate-limit reset no longer delays a 5xx retry; tool calls with the same credentials share one rate-limit budget; request-specific AI errors no longer open the provider breaker.
- Sprints on multi-repo boards act on the configured repository's issue; `manage_issues` update can clear a milestone or body; listing with several labels returns issues carrying all of them (and says when GitHub's 1,000-result search cap cut it); labels resolve case-insensitively; project `visibility` is reported correctly; up to 100 labels and assignees are read per item.
- AI: `materialize_tasks` scopes milestones and sprints to the PRD, never reuses a closed milestone or ended sprint, and serializes concurrent runs; triage, enrich and roadmap read past 200 project items; `triage` with `apply` never writes when the issue read failed; `maxTasks`/`includeSubtasks` are honoured; a budget-skipped AI step reports `meta.degraded`.
- Insights: an incomplete run resolves nothing; equal scores rank the longest-standing first; severity bands are settable through `update_policy`; trends default to 7 days. Events: SSE replay pages past 100 events, filters by subscription and never duplicates or reorders across the reconnect; a late AG-UI viewer gets the current state. `IDEMPOTENCY_CONFLICT` and invalid-action errors carry `_meta.error`; every destructive action accepts `dryRun`; next actions advertise their real effect.
- Registry writes that GitHub answers with a 5xx (an HTTP 500 on a Contents PUT, a failed `createCommitOnBranch`, a connection that broke after the request left) are replayed like a lost race instead of failing the call: `register`, `heartbeat`, `checkout_task`, `release_task`, `complete_task`, the review hand-overs, budget writes, the ops policy and the insight state re-read the branch, report success for a write that did land without writing it twice, and write again one that did not. At most 3 replays with a 125 ms to 1 s backoff; a failure that persists is surfaced as before (`GITHUB_SERVER_ERROR`, or `GITHUB_OUTCOME_UNKNOWN` for a mutation GitHub failed on its side). A seed run saw `agent_work.register` fail four times while GitHub answered every Contents write with 500 for 13 minutes.
- `ai_generate` `materialize_tasks` that fails part of the plan (GitHub answering a write with an internal error, say) now lists the call to send again in `nextActions`: the tasks it already created are found by their key and kept, and only the missing ones and their blocked-by links are written. No issue is written while the `labelPrefix` label cannot be created: a re-run finds the tasks by that label, so an issue without it would have been written twice.
- Work closed through the review loop now has a claim-to-close time. A hand-over rewrites `agent_claimed_at` (the review wait) and approval clears it, so cycle time, `inflight_etas` and the cycle-time chart had no sample for the main workflow. A new board field `agent_started_at` records the first work claim of an item (written once; a reviewer's claim, a release, a re-claim after a rejection, a hand-over and a verdict leave it alone) and the snapshot item exposes it as `startedAt`. `agent_scorecards` `cycleTimeP50Hours`, `inflight_etas` (its basis and each task's start) and `cycle_time_chart` measure from `startedAt`, falling back to the claim time for items claimed before the field existed. Existing projects get the field from the next checkout or `agent_manage setup_fields`; `system doctor` reports it as missing until then.
- `manage_issues create` with an unknown issue `type` is refused as `UNKNOWN_ISSUE_TYPE` before the issue is written (it was created first, then answered `ISSUE_TYPE_NOT_SET`); `ISSUE_TYPE_NOT_SET` now only means the type write failed after the issue exists.
- Every `manage_sprints` action that addresses a sprint (`get_metrics`, `list_items`, `update`, `add_issues`, `remove_issues`, `delete`, `assign_items`) answers an unknown sprint id as `ok:false` `SPRINT_NOT_FOUND` with a hint and a `list` next action (only `delete` did); an unknown project is left to the generic not-found.
- A foreign-repository node id refused by `GITHUB_REPO_ALLOWLIST` inside a service call (e.g. `manage_issues add_blocker`) is `REPO_NOT_ALLOWED` with the allowed repositories, not a protocol error.
- A folded similar-insights row (`insights` `list`/`list_all`, `group`) names every member it stands for: `group.refs` lists the ref of each one, strongest first, instead of only the top three, so "(+8 similar)" no longer hides which items they are.
- `pr_merged_unsettled` now fires for work submitted for review: submitting clears the board claim, so the holder is read from the registry agent on the task (as `pr_ci_red`, `pr_stale` and `work_product_failing` already did) instead of requiring a board claim that an item in review never has.
- Dashboard: the Executive release-readiness panel always answered 400; without `?milestone` the brief now judges the nearest-due open milestone and names it. Attention headlines count the real total ("showing the top N of T") on REST and live updates, and the lower-bound notice no longer disappears when a live frame arrives. The agent roster shows one health verdict per agent (a silent agent holding a claim reads "stale", never "working"), most urgent first, with a state-count bar.
- Dashboard: tables become cards on narrow screens so the verdict and budget columns stay visible; brief caveats and per-panel "Updated" times are shown; raw tool-call JSON moved behind a disclosure; sprint bars carry legends; the Live indicator is not colour-only; unknown URLs are corrected; border contrast and 44px touch targets meet WCAG minimums.
- Fleet budget projects each owner's run-out time (linear burn since the budget window began) instead of showing none. Release readiness answers "unknown" instead of Ready when the read was incomplete. Sprint health no longer shows a fabricated scope-removed 0. Throughput headlines from capped history are marked as lower bounds. Review wait counts from submission, so a comment no longer resets it.
- Agent loop: every refusal names a next call (an unknown agent points to `register`, a bad task id explains the format), a blocked heartbeat no longer suggests submitting, and `check_work_status` guides each PR state. `smart_assign` weighs priority and offers unmatched work instead of dropping it.
- Four flow insights rank by age instead of tying alphabetically.
- Calls against an unreachable GitHub (DNS or connection failures) fail fast with the transient `GITHUB_UNREACHABLE` after one quick retry, instead of hanging for a minute. A write whose connection drops after it may have been sent (reset, timeout) fails with `GITHUB_OUTCOME_UNKNOWN` (read the resource back before retrying) instead of claiming it never reached GitHub.
- Review handoff is crash- and race-safe: a submitter's retried `submit_for_review` is idempotent and `release_task` refuses a submitted task (`CLAIM_HELD`, next call `withdraw_submission`) instead of stranding it; concurrent approve/reject verdicts win the registry before touching GitHub, so only one lands; registration and takeover of one identity resolve atomically across processes; a claim whose board projection was lost in a crash is re-projected by `checkout_task` or `heartbeat`; the reaper clears the board only after its guarded commit; a heartbeat never moves a review claim out of review; the review queue skips reviews the caller cannot approve.
- An idempotent replay (`idempotencyKey`) answers the original outcome with `replayed: true` instead of an `OutputContractViolation`; `replayed` is an envelope field on every outcome.
- An unknown id is a typed `NOT_FOUND` refusal (`isError`, `state.hint` naming the id, `nextActions`) on every tool instead of a protocol-level -32001 / -31002. `manage_project` `mark_as_template` / `unmark_as_template` refuse a user-owned project with `VALIDATION_FAILED`.
- `analytics.sprint_burndown` and `sprint_velocity` read the same project snapshot as the dashboard charts (one unit rule, one done rule, one item cap); `totalScope` is today's scope and `scopeAdded` is new. Without `sprintId` they report the running sprint only.
- `status_draft` matches a risk on its whole subject (`milestone v1` no longer matches `milestone v1.1`); `sprint_health` carries an ended sprint's open work over to the next sprint instead of proposing `remove_issues`.
- The in-review rejection scan reads each board item from its own repository; the repository allow-list check looks node ids up 100 at a time.
- `system.setup_readiness` and `doctor` evaluate the server's `PROJECT_ID` when no `projectId` is passed, as the `doctor` CLI does (`setup_readiness` accepts `projectId`); a capability blocked by read-only mode names `MCP_READ_ONLY` first in its fix.
- A GitHub 422 or GraphQL `UNPROCESSABLE` error is a `VALIDATION_FAILED` refusal (isError, message, hint, `discover_tools` next call) instead of an internal error; `manage_project` `list_templates` and `copy_from_template` for a user (non-organization) owner refuse with `VALIDATION_FAILED` naming the owner.
- GitHub writes are no longer replayed after a 5xx or connection reset; `Retry-After` takes precedence and a wait over 30 s returns a rate-limit error. Project and workflow tools keep the real error code. Sprint add/remove reads the board once (capped at 2,000 items, flagged when truncated). User-owned project lookup works for organizations and users.
- Agent invariants: a task with a live claim never re-enters the pool and `reclaim_stale` frees orphan claims (`orphanClaimsFreed`); a task in review is never reclaimed and a budget update no longer overwrites `needs_review`; checkout never clears an exhausted budget and a second parallel checkout by the same agent is refused; a reviewer cannot be the submitter or in its subagent tree; approve re-checks that the PR is open (`PR_CLOSED`); a board status of review alone is not a submission; convergence never closes unreviewed work; an evicted unpaid debit stays owed.
- `system audit_summary` groups refusals and errors by their real codes.
- The exec runs-out date counts budget owners with under two days of history at their own linear burn instead of leaving them out, so it no longer lands too late.
- `manage_project set_field_value` on a status field stamps `Status Entered At`, so time-in-stage counts from the real move. `sprintBehindAtRisk` now lowers the confidence of an at-risk `sprint_off_track` insight.
- Concurrent registry writers no longer fail each other: GitHub's 422 `Reference cannot be updated` is a lost compare-and-swap that is retried, like a non-fast-forward, in every registry store, and contention that outlasts the retries is `CLAIM_CONFLICT` instead of an internal error. `checkout_task` and `release_task` make fewer sequential GitHub round trips (registry commits write file contents inline and reuse this process's last known branch head).
- `checkout_task` identifies the agent before it asks for a project: an unknown agent is `AGENT_NOT_FOUND` even on a server without `PROJECT_ID`.
- A read-only or deny-listed action answers `PolicyDenied` even when its arguments are invalid, as the server instructions promise.
- `manage_project list_items` with `view: "detail"` returns its published item shape (by-name values in `fields`) instead of failing with `OutputContractViolation`. `list_linked_teams` on a user-owned project refuses with `VALIDATION_FAILED` like the other team and template actions.
- A connection that fails before the request is sent (DNS, refused, TLS handshake) is retried for every method and then answers `GITHUB_UNREACHABLE`, instead of "GitHub server error (500)"; this also covers the agent registry.
- `ai_plan.plan_project_roadmap`, issue enrichment and triage read project items 100 per page instead of failing on GitHub's 100-record limit. `ai_generate` `add_feature`, `analyze_complexity`, `expand_task` and `create_traceability_matrix` return their published result instead of a text envelope.
- Remote MCP builds its per-request server in a few milliseconds: compiled tool schemas are reused across requests instead of recompiled (about 350 ms per request before).
- Every GitHub request has a deadline (`GITHUB_REQUEST_TIMEOUT_MS`, default 20 s): a hung read is retried once and then refused as `GITHUB_UNREACHABLE`, a hung write as `GITHUB_OUTCOME_UNKNOWN`, instead of holding the tool call until the client gives up.
- `checkout_task` with `reviewQueue: true` and an `issueNumber` that is on the board but not awaiting review answers `NOT_IN_REVIEW` (next call: the review queue) instead of `ISSUE_NOT_IN_PROJECT`; a task held by another agent or reserved for its author answers `TASK_NOT_CLAIMABLE` with the reason.
- `manage_milestones` create and update accept the date-only `dueDate` their schema shows (`2026-03-31`) instead of GitHub refusing it; every form is sent as a UTC timestamp.
- `manage_sprints` `list` (detail view) and `update` return the sprint goal stored with the sprint instead of the placeholder "Sprint created from GitHub Projects iteration".
- `manage_issues`: `reprioritize_sub_issue` works (it asked GitHub for a field that does not exist); removing a blocker that is not there is refused `DEPENDENCY_NOT_FOUND`; a dependency GitHub rejects (a cycle, self-block or duplicate) is `VALIDATION_FAILED` with a `list_dependencies` next call. Every GraphQL `VALIDATION` error is now `VALIDATION_FAILED` instead of an internal error.
- `manage_project get_field_value` on a field the item has no value for answers `null` with the field's real name and type; an unknown field or item is `NOT_FOUND`; values past the item's first 50 are found. A complete `list_items` page no longer reports a `total` larger than what it lists.
- A `NOT_FOUND` from `manage_prs`, `manage_releases`, `manage_branches`, `manage_workflows` and `manage_automation` carries the `state.hint` naming the missing id and the next calls, like every other tool.
- The HTTP server no longer resets a connection whose handler works longer than `HTTP_TIMEOUT_MS` (dashboard calls that read GitHub for several seconds failed with "fetch failed"); the setting now bounds how long a client may take to send its request headers.
- Concurrent registry writers in separate processes: GitHub's "is at X but expected Y" answer to a lost head race is retried like any lost compare-and-swap (then `CLAIM_CONFLICT`), instead of surfacing as a permission error; a refusal computed on a head another process has moved is re-checked on the real head before it is answered, and an unknown agent there is `AGENT_NOT_FOUND`.
- An agent whose submitted task can never be reviewed (its issue closed, or its board item deleted) is no longer stuck: `withdraw_submission` ends the submission with a warning, and `reclaim_stale` frees such submitters (`deadSubmissionsFreed`). A submitter's `CLAIM_HELD` on `release_task` names `withdraw_submission` first.
- `manage_issues reprioritize_sub_issue` without `afterIssueNumber` moves the sub-issue to the top (before the current first sibling; a no-op when already first) instead of being rejected by GitHub ("Either a beforeId or afterId must be provided").
- `manage_prs merge` on an already-merged pull request is refused `NOT_MERGEABLE`, naming its merge commit, like its `dryRun`; it no longer reports a fresh merge (GitHub answers the repeat merge with success).
- `manage_sprints find_by_date` and `get_config` saw no iterations at all: the iteration field's iterations were dropped when the project's fields were read. They are now carried, ended iterations included (`get_config` gains `completedIterations`), so `find_by_date` finds today's sprint and dates in past sprints.
- A sprint's `endDate` is its last day, inclusive, as documented: a sprint from Dec 17 to Dec 30 lasts 14 days, is active through Dec 30, and the next sprint can start Dec 31 with no day in no sprint. Read back, `endDate` is the last instant of that day. Create and update accept a one-day sprint, refuse an end before the start, and no longer stretch a short sprint to 7 days.
- `manage_status_updates` list, get and create publish a status update without a status (GitHub allows it) with `status: null` instead of failing with `OutputContractViolation`.
- AI triage, task materialisation and PRD storage reuse an existing label whatever its case and treat GitHub's "already exists" as success, instead of failing the batch. Duplicate detection, triage and AI grounding read issue bodies without the hidden idempotency marker, so a near-verbatim restatement scores as a duplicate again.
- Faster agent registry writes: a claim or release commits both registry files with one GraphQL `createCommitOnBranch` (compare-and-swap on the expected head) instead of three REST calls, does not re-read files this process just committed, and reads the claim pool beside the registry. A refused checkout now costs that one pool query; it still writes nothing.
- `analytics` `agent_scorecards` credits work closed through the review loop to the agent that submitted it. Submitting clears the claim and approving clears the agent's current task, so every item closed that way was in no scorecard (four closed items, engineers at 0 closed). The submitter is now read from the item's newest hand-over comment, and a merged PR counts for the agent that delivered its item. Closed work no scorecard can count is named in a caveat: an item no hand-over comment among its 10 newest attributes, one delivered by an agent no longer registered, and closed items with no usable claim time left for `cycleTimeP50Hours`.

## [6.0.0] - 2026-12-08

Everything since 5.1.1. Upgrading from 5.x: read the [6.0 migration guide](docs/MIGRATION-6.0.md). The server now exposes 21 tools and 195 actions (5.x: 21 / 175).

### Changed

**Breaking: the tool contract**
- Every tool is built from per-action specs ([ADR-015](docs/adr/015-per-action-tool-specs.md)). Inputs are strict: an unknown, missing or mistyped parameter is refused before any handler runs with an error that names the field and lists the action's valid parameters; an unknown or missing `action` lists the tool's valid actions. Every tool's `_meta.schemaVersion` had a MAJOR bump (for example `agent_work` 4.0.0, `manage_sprints` 3.2.0, `manage_events` 3.0.0).
- Every list action returns a `ListResult` `{items, total?, pageInfo {hasMore, nextCursor?}, truncated, view}` with one paging vocabulary (`limit`, opaque `cursor`, `view` = `summary` | `detail`); the silent caps on issues, milestones, automations and projects are gone. Every mutation returns an `ActionOutcome` `{ok, code?, state?, data, failures?, nextActions}`: a refusal is `ok: false` with a stable `code` and the result is marked `isError`; a batch with any failed target is `ok: false` with one failure per target ([ADR-013](docs/adr/013-response-contract-v2.md)).
- A task id is the GitHub issue number as a digit string (`"42"`). `issue-42`, `#42` and `042` are rejected with an error naming the expected format; they are no longer normalised.
- `manage_iterations` is folded into `manage_sprints` (`get_config`, `find_by_date`, `assign_items`, `list_items`). Every `manage_sprints` action needs a project: `projectId`, else the server's `PROJECT_ID` (no "newest project" fallback); issues are passed as `issueIds` (digit strings; replaces `issueNumbers`), the sprint goal as `description` (replaces `goals`).
- `system` `setup_project_fields` and `manage_project` `setup_agent_fields` are removed; `agent_manage` `setup_fields` is the one home.
- `ai_generate` PRD actions are PRD-as-issue: `draft_prd`, `get_prd`, `revise_prd`, `generate_tasks` replace `generate_prd`, `enhance_prd`, `parse_prd`. A PRD is a `prd`-labelled issue and its id is the issue number. `ai_plan` `generate_roadmap` no longer takes `projectId` (use `plan_project_roadmap`).
- AI writers (`ai_analyze`, `ai_plan`, `ai_generate`) preview unless `apply: true`; `autoApply` / `autoCreate` are renamed `apply`. Without a provider key every model-backed action answers `AI_UNAVAILABLE` at once; a failed model call is `AI_CALL_FAILED`; every AI result carries `meta {degraded, model, provider, usage, groundedOn}`. Prompts are grounded on the real sprint, backlog, issues, milestones and labels, and invented labels, issues or milestones are discarded and reported, never written.
- `agent_manage` `reclaim_stale` takes `staleAfterMinutes` (5.x: `timeoutMinutes`) and no longer defaults it: omitted, each agent is judged against its role's limit in the team policy. `submit_work_product` no longer takes `issueNumber`. `agent_manage` `list` and the other list actions page.
- `agent_work` `heartbeat` `status` is `working` or `blocked` (`needs_review` removed; hand work over with `submit_for_review`); `blockers` is now `blockerDescription`. `validate_work_product` and `check_work_status` no longer take `agentId`.
- `manage_events` `subscribe` takes `filters[]` and a `transport` (`sse` default | `internal`) instead of `eventTypes` / `callback`; the outbound `webhook` transport and its `endpoint` are removed. Events are CloudEvents 1.0.
- `manage_sprints` `delete` previews with `dryRun: true` and otherwise requires `confirm: true`.
- One default project: env `PROJECT_ID` (new in 6.0, replaces the unreleased `INSIGHT_PROJECT_ID`) is used by every project-scoped action when `projectId` is omitted, so `projectId` is published optional there; with neither the call fails `PROJECT_REQUIRED` with a hint naming `PROJECT_ID` / `projectId`. Destructive actions (for example `manage_project.delete`) and `manage_project.copy_from_template` still need an explicit `projectId`. A recommended next call omits `projectId` when it is the default; the role prompts name a `projectId` only when given one.
- `insights` `ack` and `snooze` require a `role` and hide the insight for that role only; `unsnooze` takes an optional `role`; `list` takes `agentId`.

**Breaking: the work loop**
- The review gate is strict by default. `complete_task` is refused with `REVIEW_REQUIRED` while the team policy has `workLoop.requireReview` (default true): the agent calls `submit_for_review` and a different agent's `approve_task` closes the issue (approve does not merge the PR). `reject_task` requires `feedback` and reserves the task for its author for 30 minutes (`checkout_task` takes `issueNumber` to take it back).
- With `workLoop.requireLinkedPr` (default true) `submit_for_review` and `agent_manage submit_work_product` require a PR that exists and closes the issue (`PR_REQUIRED`, `PR_NOT_FOUND`, `PR_NOT_LINKED`); `noPrReason` is accepted only when the policy turns `requireLinkedPr` off. `submit_work_product` is limited to the task's holder (or its subagents) and no longer moves the board status. Both gates are switched with `system update_policy`.
- Task claims are arbitrated on the registry branch (`claims.json`, sha compare-and-swap); the project board is a projection of it. Conditional clears never remove a claim another agent now holds, direct assignment (`assign_task`, `checkout_task issueNumber`) is gated on open blockers and board status, and reviewer claims keep the review status. `agent_manage` `assign_task` takes `skipBlocked` (default true).
- `agent_work` `checkout_task` claims only from a project: its pool is the open items of `projectId`, else the server's `PROJECT_ID` (no repository-wide pool; with neither the call fails `PROJECT_REQUIRED`), so an old issue that is not on the board is never claimed. An epic or PRD (issue type `Epic`/`PRD`, an `epic`/`prd`/`type:epic`/`type:prd` label, or an issue with open sub-issues) is never handed out by `checkout_task` (a direct `issueNumber` is refused `TASK_NOT_CLAIMABLE`) or `smart_assign` (reported as a skipped issue with reason `container`); its sub-issues are the work. `complete_task` auto-claims the next task from the board the finished task was on.
- Stale agents are judged by one rule everywhere (reclaim, the scheduler, rebalance, briefs): the role's limit in the team policy. `AGENT_STALE_AFTER_MINUTES` is removed (see Removed).
- One agent-health rule (exhausted, stale, blocked, working, idle, offline; each agent is in exactly one state) drives `agent_manage` `attention`, `get_swarm_status`, `get_budget` (new `health`), the insights and the dashboard fleet view, so they agree on the counts. An agent with tokens left is never reported exhausted whatever its registry status says; stale and offline agents are not idle. `get_swarm_status` counts are now exclusive (`offline` is new, `isStale`/`isBlocked` are gone from the detail rows in favour of `health`), rows are ordered most urgent first, `limit` defaults to 10 and `staleAfterMinutes` is optional (omitted: each role's limit in the team policy).
- `agent_manage attention` is bounded: `limit` (default 3) / `cursor` / `view` page one row per agent (most urgent first, `swarm.attention` is a `ListResult`), `swarm.groups` collapse the noise into one row per reason with a count, examples and one bulk call, and a stale agent's next call is `reclaim_stale` / `cleanup_registry` (dry run), not `get_activity`; the default response for 61 agents is under 2 KB.
- `insights list` pages (`limit` + `cursor`, `pageInfo`, `total`; `suppressed` now counts only what ack, snooze or `minSeverity` hid), folds three or more near-identical insights of one type into one with `group {count, refs}`, ranks a milestone that is really slipping above dormant ones, raises `agent_stale` once for the whole fleet, and `unowned_ready_work` counts idle agents by the shared rule. `list_all` summaries keep `next`; `ack` / `snooze` of an unknown id answer with a `list` next action.
- Dead ends carry a next step: a reviewer's `checkout_task` on an empty review queue answers "No task is awaiting review" with a `get_my_state` follow-up (and a work checkout on an empty pool the same); `check_work_status` with no PR recorded recommends the holder's `agent_manage submit_work_product`; follow-up `checkout_task` calls name the task's project, and with no project known the follow-up is `manage_project list`. `release_task`, `complete_task`, `approve_task` and `reject_task` return the task's `projectId`.
- Worker-loop latency: `checkout_task` writes the claim to the board in one request (no read before or after it), reads the registry once, fetches the issue context and rework feedback while the claim is written, and caches the project's field ids for 5 minutes; `release_task` clears the board in one request; the first `heartbeat` after a claim is a single board write; a heartbeat that changes nothing the registry stores skips the registry write. Round-trip budgets: claim 18 -> 11, heartbeat 5 -> 2, release 13 -> 8 requests.

**Breaking: configuration and HTTP**
- `WebhookServer` is now `HttpServer`, the single HTTP listener, with webhooks, events, health, MCP, A2A, AG-UI, dashboard and OAuth metadata registered as route modules. Environment variables are renamed with no aliases: `WEBHOOK_PORT` -> `HTTP_PORT`, `WEBHOOK_HOST` -> `HTTP_HOST`, `WEBHOOK_TRUSTED_PROXIES` -> `HTTP_TRUSTED_PROXIES`, `WEBHOOK_ALLOWED_ORIGINS` -> `HTTP_ALLOWED_ORIGINS`, `WEBHOOK_RATE_LIMIT` -> `HTTP_RATE_LIMIT`, `WEBHOOK_RATE_WINDOW_MS` -> `HTTP_RATE_WINDOW_MS`, `WEBHOOK_TIMEOUT_MS` -> `HTTP_TIMEOUT_MS`. `WEBHOOK_SECRET` and `WEBHOOK_ALLOW_UNSIGNED` are unchanged.
- `AUDIT_LOG_ENABLED` now defaults to `true`.
- Node floor is `>=22.15.0` (was 22.12; the OpenTelemetry floor); CI also tests Node 26.

**Behaviour changes**
- Sprint goals (`description` of `manage_sprints create` / `plan` / `update`) are stored as a project status update dated to the sprint; `get_current` and the PM brief read them back. A goal that cannot be saved is reported (`PARTIAL_FAILURE` / `GOAL_NOT_SAVED`), never as success.
- Decision state moved to GitHub: unpaid budget debits and the insight-push baseline live on the `agent-registry` branch (sha CAS), and `manage_issues create` idempotency keys are a hidden marker in the issue body looked up before create. Event history and the audit log stay per-instance logs (single-writer deployment; see the architecture state-of-record map).
- `system policy` reports the team policy (stale thresholds, work-loop gates) stored on the registry branch ([ADR-021](docs/adr/021-team-process-policy-on-the-registry-branch.md)); `system update_policy` changes it.
- `POST /webhooks/github` answers HTTP 200 `skipped` for a repository outside the allow-list or an event with nothing to record (GitHub does not retry or flag it), and 500 when an event could not be stored (the delivery is not remembered, so the retry is processed). Project item webhooks resolve to `owner/repo#N`; merged, closed or reviewed PRs and finished checks refresh the live snapshot.
- A known path requested with an unsupported method answers `405` with an `Allow` header (was `404`). The `503` for a route with no inbound authentication reads "API disabled: no inbound authentication is configured" on every route (it said "Events API disabled" even on `/mcp`). A quiet `/events/stream` is no longer cut by the socket timeout.
- The snapshot reads PRs merged in the last 7 days, so `pr_merged_unsettled` fires for "PR merged, task still in review". `prd_unplanned` counts a PRD as planned when its tasks are its sub-issues or say "Part of PRD #N"; the `ai-generated` label heuristic is gone.
- Issue types: the native `setIssueType` is tried first and a label fallback is reported in the result; `create_draft` returns `itemId` (`PVTI_`) and `draftIssueId` (`DI_`); `manage_issues list` takes a milestone number and maps `none` / `*` to GitHub's has-none / has-any filters. GraphQL errors name their code and path instead of "GitHub API error (undefined)". REST calls pin `X-GitHub-Api-Version: 2026-03-10`.
- Copilot-delegated work: synthetic `copilot-<n>` agents are never reported stale, skipped by `smart_assign` and not reclaimed.
- `analytics` `status_draft` no longer counts empty past-due milestones as risks or asks and no longer lets them drive `suggestedStatus`: they are reported once as `housekeeping` with a close call. Risks, asks and rationale are capped at 5 with "…and K more", and the response carries the body once (in the `create` call; the `components` list is gone from the tool, the dashboard keeps it). `manage_milestones` `get_overdue` leaves milestones that hold no issues out of the list (counted in `emptyPastDue`; `includeEmpty: true` lists them) and reads GitHub's own milestone counts instead of every repository issue.
- `analytics` `sprint_velocity`, `sprint_burndown`, `cycle_time`, `throughput` and `project_summary` return the brief envelope: a one-line `verdict`, `snapshot`, `caveats` (a "not enough data" caveat below 5 finished items, 3 finished sprints) and `nextActions`. `sprint_plan_preview` fixes "1 item has no estimate and was sized 1" and, with no velocity history, proposes the same call with a `capacity`.
- Dependencies: AI SDK 7.1.1 (`generateObject` / `system` migrated to `generateText` + `Output` and `instructions`), `@ai-sdk/provider` 4.0.40 with `@ai-sdk/google-vertex` 5.0.155, OpenTelemetry 3.1.2 / 0.302, Biome 2.6.10, Vite 8.4.1, Vitest 5.1.2.

### Added
- **Remote MCP:** a remote `/mcp` caller may act only as agents its principal registered; principals in `REMOTE_ORCHESTRATOR_PRINCIPALS` may act as any agent (`PolicyDenied` otherwise; an `EVENTS_AUTH_TOKEN` caller is the fixed principal `shared-token`), and audit rows carry the principal and the agent id (stdio is unchanged). `MCP_HTTP_ENABLED` serves the same tools, prompts, resources, policy and audit as stdio over stateless Streamable HTTP at `POST /mcp`, behind inbound auth and an `Origin` check; the inbound principal is the audit actor ([ADR-016](docs/adr/016-remote-mcp-streamable-http.md)). Compose `remote` profile.
- **A2A v1 adapter** (`A2A_ENABLED`, `A2A_PROJECT_ID`): agent card at `/.well-known/agent-card.json` and JSON-RPC at `POST /a2a` over the task pool; the issue number is the task id and pool states map to A2A states ([ADR-017](docs/adr/017-a2a-task-pool-adapter.md)).
- **AG-UI stream** (`AGUI_ENABLED`): `POST /agui` streams `STATE_SNAPSHOT`, JSON Patch `STATE_DELTA` and domain events, shared per role and project, with backpressure resync ([ADR-018](docs/adr/018-ag-ui-dashboard-stream.md)).
- **Dashboard API and UI** (`DASHBOARD_ENABLED`): read-only `/api/v1` on the same services as the tools and a React SPA at `/ui` with exec, PM, EM, orchestrator and reviewer views, live through AG-UI ([ADR-019](docs/adr/019-dashboard-json-api.md), [ADR-020](docs/adr/020-dashboard-ui-spa.md)).
- **Copilot coding agent as a worker** (`COPILOT_AGENT_ENABLED`): `agent_manage delegate_to_copilot` and `copilot_status`; its PR is tracked as a work product and a signed `pull_request` webhook syncs the issue.
- **`insights` tool** (`list`, `list_all`, `ack`, `snooze`, `unsnooze`): a bounded project snapshot feeds 25 detectors that raise ranked insights per role (`exec`, `pm`, `em`, `orchestrator`, `worker`, `reviewer`) with evidence, a forecast and ready-to-send next calls; state on the registry branch. `PROJECT_ID` / `INSIGHT_PUSH_INTERVAL_MS` push new or worsened insights to the event stream and to `github://attention/{role}` subscribers.
- **Role briefs** in `analytics`: `milestone_health`, `sprint_health`, `release_readiness`, `status_draft` (preview), `sprint_plan_preview`.
- **Agent operations:** `agent_work get_my_state`; `agent_manage attention`, `fleet_budget`, `list_work_products`, `release_claim` (frees an orphan claim).
- **Operations:** `system doctor` (every finding carries its fix), `audit_query` (cursor-paged audit log), `policy` and `update_policy`; `MCP_READ_ONLY` and `MCP_DENY_ACTIONS` enforced before any execution from each action's declared effect; `_meta.rateLimit` on every response; `GITHUB_REPO_ALLOWLIST` with `owner` / `repo` scoping on repository actions (`REPO_NOT_ALLOWED`).
- **Team process policy** on the registry branch (`ops/policy.json`): stale thresholds (`stale.defaultMinutes`, `stale.perRole`) and the `workLoop` gates.
- `ai_generate` PRD-as-issue actions (`draft_prd`, `get_prd`, `revise_prd`, `generate_tasks`), PRD-linked and idempotent task materialization with `dryRun`; `ai_plan plan_project_roadmap` (preview, or `apply: true` to create milestones).
- **Events:** CloudEvents 1.0, wider webhook coverage (reviews, check runs and suites, sub-issues, dependencies, all project item kinds), `/events/recent` and `manage_events` cursor paging, SSE resume from the last event id, a JSONL event log, and `pool.*` events (`pool.pr_merged`, `pool.pr_closed`, `pool.pr_reviewed`, `pool.checks_completed`); server-side mutations publish `mutation.completed`.
- **MCP surface:** server instructions at `initialize`, six role prompts (`pm_standup`, `sprint_planning`, `exec_status`, `fleet_triage`, `review_queue`, `worker_loop`), the `github://attention/{role}` resource, W3C `traceparent` from request `_meta` as the correlation id, retired granular tool names answered with `-32602` naming the compound tool and action, 2026-07-28 spec readiness, and typed `SAMPLING_UNAVAILABLE` when the client lacks sampling.
- **Tool presets and a smaller tool surface:** `MCP_TOOL_PRESET` (`worker`, `reviewer`, `orchestrator`, `pm`, `exec`, `all`; stdio, and the default for remote) and `/mcp?preset=<name>` per remote session list only that role's tools (an unknown name is a 400 naming the valid ones); a preset combines with `MCP_TOOL_GROUPS` by intersection and `discover_tools` is in every preset ([ADR-022](docs/adr/022-tool-presets-and-listing-size.md)). `tools/list` states each parameter once (248 KB -> 148 KB for all 21 tools; 34 KB for `worker`) and the `$schema` marker is gone. `discover_tools` with no arguments returns a 7 KB overview (domain, tool, summary, action names) instead of the 54 KB full catalog; `domain` (now also `branches`, `releases`, `workflows`), new `tool` and new `action` return the detail.
- **Deployment and tooling:** compose profiles (default, `events`, `seed`, `journey`, `remote`), a named runtime image stage with writable `/app/cache` and `/app/audit`, a real-API seed (`pnpm run seed`) with role journeys over stdio, and `scripts/wizards/oauth-live-verify.sh` for OAuth live verification.

### Removed
- **Breaking:** environment variable `AGENT_STALE_AFTER_MINUTES`. The stale threshold is the team policy's `stale.defaultMinutes` / `stale.perRole` (`system update_policy`); the auto-reclaim sweep and `system policy` read it from there. `AGENT_RECLAIM_ENABLED` and `AGENT_RECLAIM_INTERVAL_MS` are unchanged.
- **Breaking:** the `manage_iterations` tool, the `manage_events` outbound `webhook` transport, the `needs_review` heartbeat status, `system setup_project_fields`, `manage_project setup_agent_fields`, `ai_generate` `generate_prd` / `enhance_prd` / `parse_prd`, and the `WEBHOOK_*` HTTP variables listed under Changed.

### Fixed
- `insights`: acknowledging or snoozing a folded group row now acts on each current member (own id, own score) instead of the shared group id, so a member that appears later is no longer hidden; a group row's id names its member set and a stale one fails `INSIGHT_NOT_FOUND` (insights schema 2.2.0).
- Agent health: staleness compares the exact silence with the role's limit (as `reclaim_stale` does) instead of whole minutes, so a limit under a minute marks an agent stale in the insights, `attention` and `get_swarm_status` as it does in the sweep.
- Registry-branch files (agent registry, insight ack/snooze state, ops policy, claims, push baseline): a read right after our own write can no longer return the version it replaced (GitHub contents read lag); e.g. a just-snoozed insight stayed listed.
- Budgets: a `set_budget` raise now unblocks an exhausted agent (status followed no write, so `deregister` and `checkout_task` refused forever); a subagent's `set_budget` writes to its budget owner instead of being dropped; `set_budget` no longer overrides `hardStop`.
- Agent registry: `deregister` and `cleanup_registry` never remove a claim holder or an agent with an exhausted budget; `reclaim_stale` keeps `budget_exhausted`; rebalance, smart assign, converge and cleanup take `dryRun`; failed steps are `failures` entries, not success.
- Work loop: rework feedback reaches the claimant, approve and reject never swallow a failed write, held-task info is reported, the claiming pool is project-scoped and paged, and real cycle time and `completedToday` are reported.
- AI: with no provider (or a client without sampling) writers fail at once with `AI_UNAVAILABLE` instead of slowly with `AI_CALL_FAILED` that opened the circuit breaker, and `health_check` no longer reports sampling as an available provider; `triage` writes nothing without `apply`.
- Doctor findings for open circuits, rate limits, network and an unreachable registry carry a fix; advertised `nextAction` effects come from one rule (a `dryRun` call is a read; `remove_blocker` is destructive).
- Issues, milestones and sprints: a milestone rename no longer reopens a closed milestone, iteration assignment reports partial failures, `sprint delete` previews, refused mutations are audited as errors, event filters match, duplicate event stores no longer hide published events, branch-protection update keeps nested review settings, and `delete_draft` deletes the project item (the old mutation did not exist).
- Projects: real number, URL, owner and visibility on create; fields and views are listed (were always empty); item timestamps.
- Acceptance criteria are list items only (prose under the heading, such as a footer, no longer counts).
- `INSUFFICIENT_SCOPES` errors collapse to one actionable message; shutdown cleanup ignores already-removed files.
- Deploy: the runtime and seed images set a writable cache and audit path (the spawned server failed `mkdir` with `EACCES`).
- Latency: `checkout_task` writes the board and the agent record together and project field ids are cached for the process, so repeat claims skip the field read (live p50 on a scratch repo: checkout 6.2 s to 4.8 s; release 5.5 s and heartbeat 1.0 s).
- Insights: epics, PRDs and parents of open items no longer count as `unowned_ready_work` (the snapshot carries the native `issueType`); a claim, release, completion, approval or rejection drops the cached insights snapshot, so the next insights or brief read is fresh instead of up to 30 s stale.

### Security
- Linear `Bearer` header parsing: `parseBearerHeader` no longer backtracks on crafted `Authorization` headers (ReDoS).
- `ci.yml` declares top-level `permissions: contents: read`.
- Remote `/mcp` identity binding: a caller can act only as agents its principal registered (see Added: remote MCP); audit rows record the principal.

## [5.1.1] - 2026-11-05

### Fixed
- E2E stdio tests share one event-driven `StdioServer` harness (`src/__tests__/e2e/utils/StdioServer.ts`) that waits on protocol responses instead of fixed sleeps, removing load-dependent flakes in the protocol-compliance, stdio-transport and stdout-purity suites. No runtime change.

## [5.1.0] - 2026-11-05

### Added
- `auth login --gh`: zero-registration setup through the GitHub CLI. Ensures `gh` is logged in with `repo`, `project` and `read:org` (runs `gh auth login` / `gh auth refresh` interactively), verifies the resulting scopes and warns when a higher-priority credential would shadow gh. Mutually exclusive with `--client-id`/`--scopes`.
- `auth status` reports the GitHub CLI account, scopes, missing scopes with the fix command, and the effective credential (noting when a higher tier shadows gh).
- `GH_CLI_USER` pins the gh account (`gh auth token --user`).
- gh-sourced credentials missing the `project` scope: one startup warning naming the account and `gh auth refresh -h github.com -s project`, and the same hint appended to scope-related GitHub tool errors (other credential sources are unchanged).

### Fixed
- The `gh` token now refreshes without restarting the server: it is cached for 60 s instead of for the process lifetime (failures included), and a `401` triggers an immediate re-read and one retry when the token changed.

### Changed
- `auth status` exit code now reflects the effective credential (any tier, including gh) instead of only the stored OAuth login: `0` when a usable credential exists, `1` when none does or the only candidate is unusable. Scripts that used exit `0` to mean "a stored login exists" must check the `Mode:`/`Status:` output instead.
- `GhCliSecretProvider` is replaced by `src/infrastructure/github/auth/gh/` (token source with TTL, scope inspection, injectable `gh` runner).

## [5.0.2] - 2026-11-05

### Security
- **No unredacted error sinks left** — every remaining `console.*` / raw stderr path in production code now goes through the redacting logger or `redactSecretPatterns`: AI task tools (stderr *and* the error text returned to the MCP client), AI services (backlog prioritizer, issue enrichment, label suggestion, sprint risk), the AI fallback policy, trace events, graceful shutdown, cache persistence, config warnings/errors, the stored-OAuth warning, and the `tool`/`action`/`target`/`idempotencyKey` fields of the mutation audit log.

### Changed
- `DomainEventBus` reports handler errors through a domain-owned `setErrorReporter()` port, wired to the logger by the composition root; before wiring it prints only the message and error name. The domain layer keeps no dependency on infrastructure.
- Redaction patterns live in dependency-free `src/infrastructure/logger/redaction.ts` (re-exported from the logger) so low-level modules can use them without import cycles.

### Removed
- `bun.lock` is no longer tracked (it was gitignored and stale); npm and pnpm are the supported package managers.

## [5.0.1] - 2026-11-05

### Fixed
- **Issue assignees** — `manage_issues` `create`/`update` resolve assignee logins to user node IDs (`user(login:)`); GitHub previously rejected any call with assignees. Node IDs pass through; an unknown login fails before the mutation with `GitHub user(s) not found: …`. Ports the remaining part of [#27](https://github.com/kunwarVivek/mcp-github-project-manager/pull/27) (thanks @netztaucher; fixes #26).
- **`update` no longer clears labels** — an issue update that omits `labels` left `labelIds: []` in the mutation, wiping every label (present since 4.0.0). Omitted labels/assignees are now left untouched; an explicit `[]` still clears.

### Security
- `minimatch` 10.2.6 → 11.0.4 (transitive, via `rimraf` 6.1.4): glob-pattern denial of service (Dependabot alerts #147, #149).

### Changed
- Dependencies: `ai` 7.0.162, `@ai-sdk/provider` 4.0.35 with `@ai-sdk/google-vertex` 5.0.129 (one provider copy), `@ai-sdk/anthropic|google|openai|perplexity` latest 4.x/5.x, `@modelcontextprotocol/server|client` 2.4.0, `@biomejs/biome` 2.6.4 (Markdown/YAML formatting kept off), `vitest` 5.1.0, `vite` 8.3.5.
- CI: `actions/checkout` v7, `actions/setup-node` v7, `pnpm/action-setup` v6, `softprops/action-gh-release` v3, `github/codeql-action` v4 (Node 24 runtimes). The release job no longer restores a dependency cache before publishing with OIDC.
- README: MseeP.ai security-assessment badge ([#21](https://github.com/kunwarVivek/mcp-github-project-manager/pull/21), thanks @lwsinclair).

## [5.0.0] - 2026-11-05

### Added
- **GitHub OAuth device flow** — `mcp-github-project-manager auth login | status | logout` signs in with a GitHub OAuth App or GitHub App (`GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`, `GITHUB_OAUTH_SCOPES`, `GITHUB_OAUTH_TOKEN_FILE`). Tokens are stored `0600` (a group/other-readable file is refused), expiring GitHub App user tokens are refreshed automatically (single-flight, persisted), and the stored token is a new tier in the credential chain.
- **Six-tier GitHub credential chain** — GitHub App installation → `--token` → `$SECRETS_DIR/GITHUB_TOKEN` → `GITHUB_TOKEN` → stored OAuth token → `gh auth token`, behind one `GitHubAuth` seam (`resolveGitHubAuth()` in `src/infrastructure/github/auth/`). Static tokens are rotation-aware: a token rewritten in its tier is used on the next request.
- **OAuth 2.1 resource-server mode for `/events/*`** — alongside `EVENTS_AUTH_TOKEN`: `OAUTH_ISSUER`, `OAUTH_AUDIENCE`, `OAUTH_JWKS_URI`, `OAUTH_REQUIRED_SCOPES`, `OAUTH_RESOURCE_URL`; JWT validation (issuer, audience, exp, asymmetric algorithms, scopes), RFC 9728 metadata at `/.well-known/oauth-protected-resource`, RFC 6750 challenges, and SSE streams closed with `event: auth_expired` at token `exp`.
- **Gemini via Vertex AI** — provider `google-vertex` using Google Application Default Credentials (`GOOGLE_VERTEX_PROJECT`, `GOOGLE_VERTEX_LOCATION`); `gemini-*` models route to Vertex when it is configured.
- **Value-pattern log redaction** — credential-shaped values (GitHub tokens, JWTs, `Bearer`/`Basic` values, Anthropic/OpenAI/Google keys, PEM private keys) are scrubbed from log messages, string arguments, JSON output, error messages/stacks, the mutation audit log and startup errors.
- **Docker `/data` volume** — the image declares `VOLUME /data` and defaults `GITHUB_OAUTH_TOKEN_FILE=/data/github-oauth.json`; `mcpuser` is pinned to uid/gid `10001`.

### Changed
- **`GITHUB_TOKEN` is no longer required** — App-only, OAuth-only and `gh`-only deployments boot; with no credential at all, startup fails listing every method.
- **Package `bin` is `build/bin.js`** (also `start`, `inspect`, Docker `ENTRYPOINT`) so `auth` subcommands never boot the MCP server; `npx mcp-github-project-manager` is unchanged and `node build/index.js` still starts the server.
- **`EVENTS_ALLOW_UNAUTHENTICATED` no longer overrides configured credentials** — when `EVENTS_AUTH_TOKEN` or `OAUTH_ISSUER` is set, a token is always required. The 401 challenge now carries `realm="github-project-manager-events"`.
- **`WEBHOOK_ALLOWED_ORIGINS=*` is refused at startup when inbound auth is configured** (warning only in unauthenticated dev mode).
- **Redaction markers keep the credential kind** (`ghp_[REDACTED]`, `sk-ant-[REDACTED]`, …) instead of a bare `[REDACTED]`.
- The "no AI provider" startup warning counts `GOOGLE_VERTEX_PROJECT`.

### Removed
- The verbose startup banner no longer prints any token characters (it shows `auth: <mode> (<source>)`).

### Breaking changes
- **`github://config` resource** — `auth` changes from the string `"app" | "pat" | "none"` to `{configured, mode, source}` (`mode`: `app-installation` | `token` | `oauth-user`; `source`: `github-app` | `cli-flag` | `secrets-dir` | `env` | `oauth-store` | `gh-cli`).
- **`/health` anonymous output reduced** — unauthenticated callers receive only `{"status":"healthy"}`; server/event/subscription stats require a valid events credential.

## [4.0.0] - 2026-11-02

### Added
- **`analytics` tool** (read-only, 5 actions: `sprint_velocity`, `sprint_burndown`, `cycle_time`, `throughput`, `project_summary`) backed by `AnalyticsService` — the surface is now 21 tools / 175 actions.
- **`idempotencyKey` on create actions** (`manage_issues` `create`/`add_sub_issue`/`create_draft`/`create_comment`, `manage_milestones` `create`, `manage_project` `create_field`, `manage_sprints` `create`): a repeat with the same key and arguments within 24 h replays the first result (`replayed: true`); the same key with different arguments is refused. A result that aged out of memory is recovered from the audit log.
- **Additive pagination** — paged list actions accept `cursor` and return `nextCursor` next to `pageInfo` (`manage_project` `list_templates`/`list_linked_repos`/`list_linked_teams`/`filter_items`, `manage_issues` `search_advanced`/`list_sub_issues`, `manage_status_updates` `list`).
- **Per-tool `_meta.schemaVersion`** (all `1.0.0`) on every `tools/list` entry and tool result, pinned by a schema snapshot test.
- **Mutation audit log** — append-only, redacted JSONL of every state-changing tool call (`AUDIT_LOG_ENABLED`, `AUDIT_LOG_PATH`, default `.mcp-audit/mutations.jsonl`; actor = agent id or `token`).
- **Opt-in OpenTelemetry tracing** — `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_SERVICE_NAME` enable `tool.<name>` spans; both audit log and telemetry flush on graceful shutdown.
- **GitHub App installation auth** outranks the PAT through `resolveGitHubAuth()` + `GitHubRepositoryFactory.fromAuth` (a partial App config falls back to the PAT).
- **One `GitHubRequestExecutor`** — every GitHub call is gated on the shared `RateLimitManager` budget (`RATE_LIMIT_FLOOR`, default 100) and retried (3 attempts) through a single path.
- **Webhook hardening** — `WEBHOOK_HOST` (loopback by default), `EVENTS_AUTH_TOKEN` for `/events/*`, `WEBHOOK_ALLOWED_ORIGINS`, `WEBHOOK_RATE_LIMIT` / `WEBHOOK_RATE_WINDOW_MS`, `WEBHOOK_TIMEOUT_MS`, `WEBHOOK_TRUSTED_PROXIES`.
- **`AI_SESSION_TOKEN_LIMIT`** — per-operation token budget for AI task generation (`TokenBudgetManager`), distinct from the per-agent budget.
- **CI/supply chain** — lockfile (`check:lockfiles`) and doc-count (`check:docs`) checks, CodeQL, Dependabot, CycloneDX SBOM attached to releases.
- **ADR-005 … ADR-012** recording rich entities, the composition-root exception, the tool error contract, App-auth precedence, idempotency + audit, observability, PromptRegistry/TokenBudgetManager, and the test-tree consolidation.

### Changed
- **Error contract** — every tool failure (invalid arguments, GitHub errors, exhausted budget, executor errors) is `{content, isError: true}` with a stable code in `_meta.error`; a JSON-RPC error is reserved for an unknown tool or protocol faults.
- **Hard-stop agent budgets gate AI tools** — an exhausted budget refuses with `BudgetExhausted` (remaining/limit in `_meta.error`).
- **`manage_sprints delete` requires `confirm: true`.**
- **`manage_project update`** accepts `closed` (true closes, false reopens) or `status` (`closed` / `active` / `open`).
- **`ProjectManagementService`** is a 121-line facade of typed service getters; it has no behavior of its own.
- **Tool executors** self-construct through `createGitHubFactory()` (documented composition-root exception); the container registers the components `index.ts` owns and `index.ts` constructs none by hand.
- **`PromptRegistry` now serves every AI prompt** (versioned `{{var}}` templates); `AIResponseCache` is wired into `TaskContextGenerationService`; `TokenBudgetManager` is consumed by the task-generation services.
- **The logger honors `LOG_LEVEL` and `LOG_FORMAT=json`** (one JSON line per entry with the correlation id) and redacts secrets.
- **Domain entities carry behavior** (rich entities); the domain layer imports nothing from `services/` or `infrastructure/`.
- **Test trees merged** into `src/__tests__/` (the root `tests/` directory is gone).
- **Docs reconciled to the code** — `npm run check:docs` now also covers `AGENTS.md` / `CLAUDE.md`; `docs/TOOLS.md` tables, `architecture.md`, the remediation tracker and ADRs agree with the registry.

### Removed
- Dead modules: `infrastructure/validation`, `infrastructure/resource` (`ResourceManager`, `OptimisticLockManager`), `StructuredLogger` / `TracingLogger`, `project-types.ts`, `MCPErrorHandler`.
- The never-built `Pagination.ts` claim (superseded by `cursor` / `nextCursor`).

### Security
- The webhook/SSE server binds `127.0.0.1` by default and `/events/*` fails closed (503) without `EVENTS_AUTH_TOKEN`; `X-Forwarded-For` is honored only from `WEBHOOK_TRUSTED_PROXIES`; webhook signatures fail closed.
- Audit records and logs are redacted; CodeQL scanning and Dependabot are enabled.

### Fixed
- Documentation that contradicted the code: tool/action counts (21 / 175), the `manage_project` / `manage_issues` / `manage_sprints` / `manage_automation` / `ai_analyze` action tables, references to deleted modules, and the agent field list (seven `agent_*` fields).

## [3.0.0] - 2026-10-28

### Breaking changes — read before upgrading from 2.x
- **The GitHub token needs `contents: write`** — the agent registry is now `registry.json` on an orphan `agent-registry` branch (sha compare-and-swap), so no branch ruleset may block that branch and the repository needs at least one commit. An existing "Agent Registry" issue is imported automatically on first use.
- **`get_activity` output** — `heartbeatHistory` is removed; the response carries `heartbeatSource` and `currentTask.progress` / `currentTask.branch`.
- **`manage_automation`** — the rule actions (`create_rule`, `update_rule`, `enable_rule`, `disable_rule`, `get_rule`, `list_rules`, `delete_rule`) and `ai_analyze`/`schedule_triaging` are gone: GitHub has no such API. Use `list_workflows`, `get_workflow` and `delete_workflow`.
- **Heartbeats fail loudly** — a heartbeat that could not be written is now an error instead of a success; the first heartbeat or checkout on an older project adds the new `agent_*` fields itself (the token needs project admin, or run `agent_manage setup_fields` once).
- **Field types and view layouts** — `create_field` accepts only the types GitHub can create (text, number, date, single_select, multi_select, iteration) and views only board, table and roadmap.
- **Node.js 22.12 or newer** is required.

### Added
- **Project roles and views as claiming pools** — the platform could neither read nor set who may see a board, and it scanned the whole board client-side on every claim. `manage_project`/`set_collaborators` now sets the role of a user or a team on a project through GitHub's native `updateProjectV2Collaborators` mutation, with the four roles of its `ProjectV2Roles` enum (`ADMIN`, `WRITER`, `READER`, `NONE`), and `manage_project`/`list_views` now answers with the configuration GitHub stores for a view: the server-side `filter` it selects its items with, the fields it groups and sorts by, and the fields it shows. A named view is therefore a pool the server selects from, instead of a filter the platform re-implements on every claim. GitHub has no read path for collaborator roles — `ProjectV2` has no `collaborators` field — so the roles that come back are the ones the call granted, and a role it did not touch is reported as unknown rather than guessed.
- **Native issue dependencies, issue types and reverse membership** — the platform emulated "issue A is blocked by issue B" with a `blocked-by:#N` label plus body parsing, the issue kind with a `type:` label, and never asked which boards a task was on. GitHub has all three: `Issue.blockedBy` / `Issue.blocking` edges (written with `addBlockedBy` / `removeBlockedBy`), `Issue.issueType` (written with `updateIssueIssueType`, with the organization's type catalogue) and `Issue.projectItems(includeArchived: true)`. They are reachable through `manage_issues/list_dependencies`, `add_blocker`, `remove_blocker` and `list_issue_types`; the label emulation is still honoured, so a board wired up before the native edge keeps working. In the claim path the native edge decides whether a task is blocked, and a task that is already claimed on **another** board is no longer handed out a second time.
- **Product-level coverage of the agent lifecycle** — the live-API suite now drives the whole loop the platform promises: register → checkout → context → heartbeat → work product → submit for review → a reviewer claims it from the review queue → approve, plus the rejection path, crash recovery through stale reclaim, the budget hard stop, the PM flow (`assign_task`, `smart_assign`, `get_swarm_status`, `rebalance_workload`, `converge_project` with and without a reviewer, `converge_until_done`), native blockers with `skipBlocked`, view-scoped checkout pools, two agents racing for one task, and work-product validation. Each scenario asserts the resulting state in GitHub (issue status, project field values, registry records, comments), not just the tool's answer. The suite reads that state back through new helpers on the existing MCP test client; one full run costs about 4,500 GraphQL points.
- **Storage-seam unit suites** — a shared fake GitHub (`src/__tests__/helpers/FakeGitHub.ts`) models refs, commits and file contents with sha compare-and-swap (409 on a stale sha, 422 on an existing ref) and can hold writes back and release them one at a time, which makes registry races deterministic: the exact lost-update interleaving, many concurrent writers, two writers of the same agent, the bootstrap race, contention exhaustion and the one-time legacy migration. The work-product store's pagination and payload validation are pinned as well.
- **Roadmaps can now be persisted into an existing project** — the `ai_plan` / `generate_roadmap` action accepts `projectId` (plus optional `projectTitle`, `projectDescription`, `sprintDurationWeeks`, `targetMilestones`) and plans from the issues already in that project. With `autoCreate: true` the milestones are created and assigned to those issues. Previously the compound surface could only *propose* a roadmap; the persisting path was unreachable and ignored its `projectId`.
- **`MCP_TOOL_GROUPS` is documented correctly** — the variable filters by group name (`core`, `ai`, `agents`, `events`, `system`), not by tool name. The old `.env.example` comment listed tool names, which would have exposed nothing.
- **Multi-select project fields** — `multi_select` is one of the field types GitHub can create, so it is now offered: the field is created with its options (`multiSelectOptions`), a later update keeps the options that already exist (an option sent with its id keeps its identity, and the item values pointing at it), and a value can be set on an item (`multiSelectOptionIds`) and read back.
- **Tiered live E2E** — `pnpm run test:e2e:smoke` runs the product spine (register → checkout → heartbeat → submit → reviewer checkout from the review queue → approve → issue closed and claim cleared → deregister) in about 80 s for about 200–250 GraphQL points; `pnpm run test:e2e:full` runs every scenario for about 4,500 of the 5,000 points per hour. `E2E_TIER=smoke|full` selects the tier and the e2e runner accepts `--tier`.

### Changed
- **Heartbeats live on the claimed project item, not in the registry** — every heartbeat used to be a commit on the `agent-registry` branch. A heartbeat now writes `agent_heartbeat_at` (ISO text), `agent_progress` and `agent_work_branch` on the task's project item, and the registry is written only when the agent's status or task changes, or when an idle agent's last beat is older than the 30-minute stale threshold. Reclaim, metrics and swarm status take the newer of the item beat and the registry beat. A project created before this change needs no manual step: the first `checkout_task` or heartbeat per server process creates any missing `agent_*` field additively (concurrent first calls share one provisioning; a field of the wrong type is a hard error; a token that cannot create fields gets a message to run `agent_manage setup_fields` with a project-admin token). **Breaking:** `get_activity` no longer returns `heartbeatHistory`; it returns `heartbeatSource` (`project_item` or `registry`) and `currentTask.progress` / `currentTask.branch`. `progressSummary`, `estimatedCompletionMinutes` and `blockerDescription` travel only on the heartbeat event. The heartbeat tool now fails loudly instead of reporting success when the write did not happen.
- **A failed token debit can no longer bypass a hard stop** — the per-call debit after a tool ran was best-effort and only logged a warning. It is now retried once; if it still fails, the tool result carries `_meta.budgetDebitFailed`, the failure is logged as an error, and the debit is parked in an in-memory ledger that the agent's next `checkout_task` settles first — the checkout is refused while it cannot be settled.
- **Lint and typecheck are hard gates** — `pnpm run lint` runs `biome check --error-on-warnings`, and `noExplicitAny` / `noNonNullAssertion` are errors. The 814 warnings that had accumulated were fixed with real types (no suppressions, no `as any`), which surfaced the defects listed under Fixed.

### Fixed
- **A registered agent could vanish from the registry** — the registry was a JSON array in an issue body, rewritten on every register, checkout, heartbeat, review, reclaim, budget change and metered tool call. GitHub issue writes have no compare-and-swap, so a write-then-verify loop could not see a writer that landed after its check: agent A registered, got success, and was dropped when a writer holding an older copy landed. With two server processes registering ten agents each, five of seven reported registrations were missing afterwards. The registry is now `registry.json` on an orphan `agent-registry` branch, written through the Contents API with the sha that was read: a stale write is rejected with 409, the mutation is re-applied to the fresh list and retried with jittered backoff, and sustained contention raises an error instead of warning and continuing. The same two-process run now keeps 20 of 20. On first use an existing "Agent Registry" issue — including the duplicate registries an intermittently empty REST `labels` filter used to create — is imported once (the record written last wins; a corrupt canonical body fails closed) and rewritten to a pointer. The token now needs `contents: write`, no branch ruleset may block `agent-registry`, and the repository needs at least one commit.
- **The tool schemas advertised field types and view layouts GitHub does not have** — `create_field` offered `milestone`, `assignees` and `labels`, and `create_view`/`update_view` offered a `timeline` layout. GitHub's `ProjectV2CustomFieldType` knows only TEXT, NUMBER, DATE, SINGLE_SELECT, MULTI_SELECT and ITERATION, and `ProjectV2ViewLayout` only BOARD, TABLE and ROADMAP, so every such call ended in a GraphQL schema error. The public schemas now advertise exactly the creatable types and the three layouts, and a value that bypassed the schema (a stored or hand-built argument) is refused with a message that names the supported set instead of being silently turned into a text field.
- **The review queue was unreachable** — `submit_for_review` left `agent_claimed_by` set, and the review queue only hands out unclaimed items, so a reviewer could never pick up submitted work and the approve/reject path was dead. Submitting now clears the claim and moves the item to `agent_status=review`; approving or rejecting releases every agent that still holds the task (the submitter and the reviewer).
- **Claims could land in the wrong project** — claim, status and candidate selection used the issue's *first* project item, so an issue in several projects could be claimed or updated in the wrong one. The item matching the requested project is now used everywhere, and a PM assignment for an issue that is not in the requested project is refused instead of claimed.
- **A corrupted agent registry was reported as "no agents"** — a malformed registry silently looked like an empty one, so the platform forgot every agent. Malformed JSON and invalid agent records now fail loudly, naming where the registry lives.
- **Work products were read partially and unvalidated** — only the first 100 comments of an issue were read and each payload was cast without checking, so malformed work products were returned as valid. Comments are now read across pages and every payload is validated against the work-product schema.
- **Project field inspection failures were swallowed** — a failed field query looked like "this project has no fields", so duplicate or wrongly-typed fields were created, and a field with the wrong type was accepted. Inspection failures now propagate, an incompatible field type is a hard error with an actionable message, and a single-select field that is missing a status option gets the missing option *added* (a project created by an older version keeps working; options are never deleted).
- **The compound agent tools accepted under-specified calls** — every argument of `agent_work`/`agent_manage` was optional, so clients discovered nothing and got runtime errors instead of a protocol validation error. The schemas are action-discriminated now, and the advertised schema keeps a flat top-level property list (so clients that only read `properties` still see every argument) plus a `oneOf` variant per action that carries its required arguments.
- **`set_budget` ignored the documented argument** — the schema and the docs said `warningThreshold`, the executor read `warningFraction`, so the warning threshold was silently dropped. `warningThreshold` is now accepted as an alias.
- **`rebalance_workload` did not rebalance** — it only reclaimed stale work although the documentation promised redistribution. It now reclaims stale tasks and hands the freed work to eligible idle agents through the same capability- and budget-aware assignment path `smart_assign` uses.
- **`converge_project` bypassed the lifecycle** — it closed issues and left a comment, but the claim, the project status field and the owning agent's registry record stayed stale. With a `reviewerId` the task is settled through the normal approve/reject path; otherwise the owner is released and the project state is cleared before the fallback comment and close.
- **Blocker references were partially ignored** — `Blocked by #1, #2` only blocked on `#1`. Every reference of every supported phrase is now checked.
- **`release_task` hid a failed release** — a failed claim clear was swallowed, so the task looked released while it was still claimed. The failure is now reported and the registry claim is kept.
- **The reference agent loop was fiction** — `examples/basic/agent-loop.ts` replayed a static plan with placeholder ids (`agent-<id-from-register>`, `issueNumber: 42`) and swallowed every step failure, so it never worked and always exited 0. It is now a runnable worker + reviewer cycle over `@modelcontextprotocol/client` stdio against `node build/index.js`: every id is threaded from the previous response, a tool error, `success:false` or missing id exits non-zero, an unknown project fails at preflight, an empty queue is a clean exit, and the agents it registered are deregistered in a `finally` block. `--project` is required; `--create-demo-task`, `--reject` and `--plan` (symbolic references, no credentials) are available.
- **`ResourceCache.set()` left stale index rows** — re-setting a key with different tags or namespaces kept the old tag and namespace index entries, so `getByTag` / `getByNamespace` returned a resource that no longer carried them. The replaced entry is now removed from every index first, and the real cache has direct coverage for the capacity cap, oldest-first eviction, TTL expiry and index consistency.
- **`manage_issues/remove_blocker` returned an empty, protocol-invalid result** — the edge was removed but the MCP result carried no content block, so clients rejected the call. It now returns `{success, issueId, blockingIssueId, message}`.
- **`agent_work/validate_work_product` dropped `workProduct.agentId`** — the validated work product now reports the agent that submitted it.
- **Two writes to the same agent could revert each other** — every registry writer read the agent, changed a copy and wrote the whole copy back; on a compare-and-swap retry that stale copy was written again, so a heartbeat racing a token debit (or `set_budget`, or reclaim) silently undid the other write, and debits vanished. `upsertAgent` is replaced by `createAgent` (fails if the id exists) and `updateAgent(id, mutator)`, whose mutator runs on the freshly read record on every attempt; counters are applied as deltas. Live: 20 heartbeats and 20 `record_usage` calls fired concurrently from two server processes end with exactly the summed usage.
- **The typecheck gate never checked a test file** — `tsconfig.test.json` inherited `exclude: ["**/*.test.ts"]` from `tsconfig.json`, so `pnpm run typecheck` skipped every test. About 200 type errors had accumulated behind it (stale fixtures, mocks typed against APIs that had changed, a `ConfidenceScorer` config key the scorer never read); all are fixed and the gate now covers `src/**`, `src/__tests__/**` and `tests/**`.
- **Generated code examples were thrown away** — `TaskContextGenerationService` generated code examples and merged them into a field the guidance object never has. They now land in `contextualReferences.codeExamples`, merged with the references generator's and de-duplicated.
- **Roadmap generation saw every issue as "Untitled"** — it read `title` and `type` from project items that did not carry them. Items now carry the title the query already fetched, and the type comes from `contentType`.
- **`pnpm run docs:api` emitted an empty, wrong OpenAPI document** — it walked zod 3 internals (every schema degraded to an empty object under zod 4), listed 134 internal granular tools instead of the 20 public ones, and could not run without GitHub credentials. It now uses the same definitions the server advertises (`compound/compound-tool-definitions.ts`), emits OpenAPI 3.1 with the hybrid agent schemas, and runs with no configuration.
- **Latent crashes in response mapping now fail with a clear error** — a missing iteration field id, a non-string GitHub error payload (`isRateLimitError` called `.includes` on it) and a traceability task without `implementsFeatures`.
- **`setup_agent_fields` failed on every real project** — the field query selected GraphQL types that do not exist (`ProjectV2DateField`, `ProjectV2TrackerField`, …), so GitHub rejected it, the code treated the project as having no fields and tried to create them again. A single-select field id (`PVTSSF_…`) was also passed to `field(name:)` as if it were a name. The union's four members are now selected everywhere, through one shared fragment set, and any field node id is resolved to a name first.
- **Creating a sprint failed against the real GitHub API** — GitHub keeps one iteration per start date and drops an iteration that overlaps an existing one or starts in the past; the mutation succeeds, the response simply does not contain the new iteration, and the call failed with `Iteration "…" was not found after creation`. A new sprint now starts when the last one ends (and never in the past), existing iterations are re-sent with their ids, and the duration is rounded instead of ceiled (a 14-day sprint no longer becomes 15 days). Found by running the live-API E2E suite, which had never run before.
- **9 compound AI actions crashed on a missing argument** — `ai_analyze`/`suggest_labels`, `detect_duplicates`, `find_related` and `ai_plan`/`calculate_capacity`, `prioritize_backlog`, `assess_risk`, `suggest_composition`, `generate_roadmap`, `generate_visualization` dereferenced an argument the compound schema never required, and died with `TypeError: Cannot read properties of undefined (reading 'map')`. They now fail with a message that names the parameter (`teamMembers is required for calculate_capacity`).
- **The compound schema and the implementation disagreed on field names** — `ai_plan`/`calculate_capacity` advertised `teamMembers[].availabilityPercent` while the analyzer wanted an `availability` fraction (so availability was silently dropped), and `historicalSprints[].name` where the analyzer wanted `sprintName`. `ai_analyze`/`find_related` advertised `relationConfig` while the executor read `config`, so relation settings were ignored. Both are mapped now.
- **`createRoadmapInGitHub` honored its `projectId`** — milestones are now assigned to the project's own issues (the plan references project items, the milestone is set on the issue), instead of being created on the repository and attached to nothing.
- **`createRoadmapInGitHub` reports failures** — per-item errors were logged and swallowed; they are now returned in a `failures` array, and `updatedIssues` counts the issues that were really updated instead of being hardcoded to `0`.
- **`.env.example` / `.npmignore` / `.gitignore` / `.dockerignore` match the repo** — stale Jest, ESLint and Prettier entries removed, test sources kept out of the Docker build context, `MCP_TOOL_GROUPS` corrected.

### Removed
- **The automation rules were a fiction** — `manage_automation` offered `create_rule`, `update_rule`, `enable_rule`, `disable_rule`, `get_rule`, `list_rules` and `delete_rule` over a `ProjectV2Rule` model, and `ai_analyze` offered `schedule_triaging`. GitHub's Projects API has no such types and no such mutations: live introspection shows a `ProjectV2Workflow` type (id, name, number, enabled, project) with exactly one mutation, `deleteProjectV2Workflow`, and no `createProjectV2Workflow` at all — so every rule call failed with a GraphQL error ("Field 'createProjectV2Rule' doesn't exist on type 'Mutation'"). `manage_automation` now speaks the API that exists — `list_workflows`, `get_workflow`, `delete_workflow` over `ProjectV2Workflow` — and the rule model, the rule repository and `ai_analyze/schedule_triaging` are gone (there is no way to schedule a job through the Projects API). The published surface drops from 169 to 164 actions; the action names changed, so this is a breaking change for clients that called the rule actions.
- **82 unreachable granular executor registrations** — `dispatchTool` resolves an executor by the name the MCP client called, and a client can only call one of the 20 compound tools, so an executor registered under a granular name could never run. `src/index.ts` shrank from 1313 to 740 lines; a test now pins the invariant (every registered executor is a public tool, every public tool has an executor).
- **The test-only `issueIntelligenceExecutors` / `roadmapAIExecutors` maps** — dead in production, kept alive only by tautological tests.
- **Stale artifacts** — `bun.lock` (bun is not a supported package manager), `jest.resolver.cjs` (the runner is Vitest), `src/__tests__/test-utils.ts.new`.

### Documentation
- **README rewritten** — shorter, hook-first, with the depth moved into `docs/` (progressive disclosure).
- **`docs/` and `.planning/codebase/` refreshed** — the stack moved to Vitest 5, Biome 2.5, TypeScript 7, MCP SDK v2 and npm+pnpm; the old snapshots still described Jest, ESLint and Prettier.

## [2.1.0] - 2026-08-10

### Added
- **Per-role AI provider configuration** — each model role (main, research, fallback, prd) independently configurable with provider, API key, model, and base URL. `openai-compatible` provider type works with OpenRouter, Together, Groq, Ollama, LM Studio, Azure OpenAI, or any OpenAI-protocol endpoint. No hardcoded vendor defaults.
- **MCP sampling as zero-config AI fallback** — when no AI keys configured and client supports sampling, the server routes completions back to the calling agent (Claude, Codex, Pi). The client IS the model.
- **`validate_work_product`** (agent_work action) — reviewer inspects work product against acceptance criteria: checks test results, files changed, summary quality. Returns findings + recommendation (approve/reject/needs_work). Replaces rubber-stamp approval.
- **`decompose_task`** (agent_manage action) — PM splits a rejected task into subtasks linked as GitHub sub-issues. Enables the reject→decompose→re-assign failure recovery loop.
- **`smart_assign`** (agent_manage action) — capability-matched, budget-aware task routing. Scores agents by capability overlap with issue labels/title, role bonuses, skips stale/exhausted agents. Optional `agentIds[]` and `roleFilter` params.
- **`converge_project`** (agent_manage action) — PM drives project toward completion: iterates open issues, auto-approves passing work, auto-rejects failing, auto-decomposes fix subtasks. Project-scoped (only touches issues in the target project).
- **`converge_until_done`** (agent_manage action) — multi-iteration convergence: reports progress + next actions per iteration, returns done when all issues closed or max iterations reached.
- **`get_handoff_context`** (agent_work action) — cross-agent context for subtasks: parent issue, prior work product, rejection feedback, acceptance criteria.
- **`cleanup_registry`** (agent_manage action) — removes stale agents (no heartbeat in N minutes). Working agents never removed.
- **Human-readable work product comments** — issue comments now include agent, branch, PR, files changed list, test results table, and summary above the machine-readable JSON.

### Fixed
- **`smart_assign` stale agent scoring** — skips agents with no heartbeat in 60min, requires capability match score > 0.
- **`converge_project` scoping** — queries project items via GraphQL `node(id:)` instead of `listForRepo`, preventing unrelated issues from being closed.
- **Sprint create requires `projectId`** — fails fast with clear error instead of guessing via `projectsV2(first:1)` which targeted the wrong project.
- **AI error messages** — when provider key exists but no model configured, error now says "set AI_MAIN_MODEL" instead of misleading "set API key".

## [2.0.0] - 2026-08-09

### Added
- **PRD-to-Issues pipeline (`materialize_tasks`)** — converts AI-generated tasks into real GitHub project hierarchies:
  - Creates milestones, sprints (GitHub Projects V2 iterations), and issues per phase
  - Bottom-up dependency sequencing via `DependencyGraph.analyze()` — tasks with no dependencies execute first
  - Issues automatically added to project and assigned to their phase's sprint
  - Label prefixing for traceability (`ai-generated`, `phase:N`, `priority:*`)
  - Acceptance criteria and dependency context embedded in issue bodies
- **PM coordination actions** — three new `agent_manage` actions for project-manager-role orchestration:
  - `assign_task` — PM explicitly assigns a specific issue (by number) to a specific agent, bypassing self-service checkout
  - `get_swarm_status` — dashboard of all agents with tasks, heartbeats, budgets, blocked/stale detection
  - `rebalance_workload` — redistributes tasks across idle agents when workload is uneven
- **Full pipeline E2E test** — 10-stage test covering PRD generation → task parsing → materialize → agent registration → PM assign_task → heartbeat + submit_work_product → submit_for_review + approve_task → get_swarm_status → summary assertions
- **Pipeline npm scripts** — `test:pipeline`, `test:pipeline:openai`, `test:pipeline:google`

### Fixed
- **Sprint-issue assignment (`addIssuesToSprint`)** — three bugs fixed:
  - `itemId` was garbage string `Issue_${id}` — now resolves to `PVTI_...` (ProjectV2Item node ID) via `resolveProjectItemIds`
  - `fieldId` passed iteration instance ID — now uses iteration FIELD ID (`PVTIF_...`) from `ensureIterationField`
  - `value` was string `"ITERATION"` — now `{ iterationId: instanceId }`
- **`ensureIterationField` project targeting** — now accepts `targetProjectId` and queries that specific project via `node(id:)`, instead of always getting the oldest project via `projectsV2(first:1)`
- **`projectId` threading** — `materialize_tasks` → `PMS.createSprint` → `SprintPlanningService` → `SprintRepo.create` → `ensureIterationField(projectId)` now correctly targets the operating project
- **Sprint create on GitHub Projects V2** — wired to real iteration field API (`updateProjectV2Field` with `iterationConfiguration`), replacing the fabricated no-op
- **`findAll` ordering** — issues, milestones return newest first (matching GitHub default), fixing the "created is NOT in the first 100" bug
- **`findById` dual format** — accepts both numeric IDs and GraphQL node IDs (`I_kwDO...`)

## [Unreleased]

### Added
- **Agentic capability waves (G9)** — five waves hardening the agent orchestration layer for any agentic harness:
  - **Real checkout strategies** — `highest_priority` (P0-P3 / `priority:*` labels), `oldest_first`, `skills_match`, `milestone_deadline` (milestone dueOn) now actually implemented; results include a `selectionRationale`
  - **Atomic claims** — TOCTOU guard re-verifies the claim is free immediately before writing; `AgentStore` registry writes use read-modify-write with verify-and-merge retry so concurrent heartbeats/registrations never drop agents
  - **Dependency-aware checkout** — `skipBlocked: true` skips tasks whose blockers (`Blocked by #N`, `Depends on #N`, `blocked` label) are still open
  - **`agent_manage/reclaim_stale`** — returns tasks from stale-heartbeat agents to the pool
  - **`agent_manage/record_usage`** — agents report token spend; budget hard stops now trigger
  - **Review workflow** — `submit_for_review` (task → review queue), reviewer `checkout_task { reviewQueue: true }`, `approve_task`, `reject_task` (pool + feedback); first-class `reviewer` role
  - **AI checkout strategy (`ai`)** — LLM-ranked task selection with graceful deterministic fallback
  - **AI-augmented task context** — `get_task_context` includes best-effort AI acceptance criteria, complexity estimate, implementation guidance, confidence
  - **Heartbeat history** — bounded (50) most-recent-first log surfaced in `get_activity`
  - **`agent_manage/get_metrics`** — aggregate + per-agent throughput, cycle time, budget burn, staleness
  - **Checkout pagination** — open-issues scan walks cursors (up to 5 pages)
  - **Harness DX** — `docs/agent-harness-integration.md` + `examples/basic/agent-loop.ts` reference loop
  - **46 new unit tests** for the agent orchestration layer (AgentStore, TaskCheckoutService, AgentBudgetService, WorkProductService, ProjectFieldSetup, AgentMetricsService)
- **Auto-reclaim scheduler (self-healing)** — the server now runs a background sweep (every `AGENT_RECLAIM_INTERVAL_MS`, default 5 min) that reclaims tasks from agents whose heartbeat exceeds `AGENT_STALE_AFTER_MINUTES` (default 30), marks them `offline`, and posts an `## Agent Task Auto-Reclaimed` audit comment on each issue. A crashed harness no longer blocks a task forever; disable with `AGENT_RECLAIM_ENABLED=false`. New `AgentReclaimScheduler` service wired through the DI container and started/stopped with the server lifecycle; 10 new unit tests.
- **`setup_agent_fields` tool** — idempotently provisions the agent orchestration project fields (`agent_claimed_by`, `agent_claimed_at`, `agent_status`, `agent_work_branch`, `agent_pr_number`); exposed as a granular tool and as `agent_manage/setup_fields` (already available via `manage_project/setup_agent_fields` and `system/setup_project_fields`).
- **Agent orchestration E2E suite (real GitHub)** — `src/__tests__/e2e/tools/agent-orchestration.e2e.ts` exercises the full lifecycle through the MCP interface (tool presence, field setup, register → checkout → context → heartbeat → work product → review → approve, double-claim rejection, budgets, crash-recovery reclaim, metrics) with graceful skip when credentials are absent. Run with `npm run test:e2e:tools:real:agent` or `node scripts/run-e2e-tests.js --agent-only --real-api`.
- **Compound Tool API** — 131 granular tools consolidated into 16 compound tools with action-based routing
  - Progressive disclosure: AI agents see 16 tools instead of 131, reducing tool-selection overhead
  - `discover_tools` meta-tool for runtime exploration of available actions and parameter schemas
  - `MCP_TOOL_GROUPS` env var for capability profiles — control which tool groups are exposed
  - `CompoundExecutor` routes actions to existing internal granular executors (unchanged)
  - Compound tools: `manage_project` (37 actions), `manage_issues` (18), `manage_prs` (7), `manage_milestones` (7), `manage_sprints` (8), `manage_labels` (2), `manage_automation` (7), `manage_iterations` (5), `manage_events` (3), `manage_status_updates` (3), `ai_generate` (8), `ai_analyze` (8), `ai_plan` (6), `agent_work` (7), `agent_manage` (6), `system` (2)
- **Agent Orchestration Layer** — 13 agent operations across 2 compound tools (`agent_work`, `agent_manage`)
  - Agent registry: register, list, deregister with subagent hierarchy (`parentAgentId`, cascade delete)
  - Task lifecycle: checkout_task (4 strategies: priority, age, skills, deadline), release_task, complete_task
  - Task context: get_task_context (enriched context with issue, milestone, related issues, acceptance criteria)
  - Heartbeat monitoring with stale-agent detection (30 min timeout)
  - Work products: submit_work_product with branch, PR, commits, files, test results
  - Budget enforcement: get_budget, set_budget with warning thresholds and hard stops
  - Activity dashboard with per-agent task, progress, heartbeat, and budget status
  - Work status: check_work_status for PR review/merge tracking
- Domain types in `src/domain/agent-orchestration-types.ts` (Agent, TaskCheckoutResult, AgentHeartbeat, WorkProduct, AgentBudget, BudgetStatus, AgentTaskContext, AgentActivityEntry)
- Infrastructure stores: `AgentStore` (issue-backed registry), `WorkProductStore` (structured comments), `ProjectFieldSetup` (custom field provisioning)
- Services: `TaskCheckoutService`, `AgentContextService`, `WorkProductService`, `AgentBudgetService`
- Tool schemas in `src/infrastructure/tools/schemas/`
- GitHub-native data model: 5 custom project fields (`agent_claimed_by`, `agent_claimed_at`, `agent_status`, `agent_work_branch`, `agent_pr_number`)

### Changed
- **Tool API migrated from 131 granular tools to 16 compound tools** (134 actions) — breaking change for MCP clients referencing individual tool names
- Granular tools retained internally as dispatch targets but no longer exposed to MCP clients
- Updated all documentation (README, architecture, TOOLS.md, CONFIGURATION.md) to reflect compound tool API

## [1.0.2] - 2026-02-01

### Added
- AI-powered sprint planning with capacity analysis (AI-09 to AI-12)
- AI-powered roadmap generation with phase sequencing (AI-13 to AI-16)
- AI issue intelligence: enrichment, labels, duplicates, related issues (AI-17 to AI-20)
- PRD confidence scoring and section-level quality metrics (AI-01 to AI-04)
- Task dependency detection and effort estimation (AI-05 to AI-08)
- Sub-issue management tools (GHAPI-01 to GHAPI-05)
- Project status update tools (GHAPI-06 to GHAPI-08)
- Project template and linking tools (GHAPI-09 to GHAPI-18)
- Project lifecycle and advanced operations (GHAPI-19 to GHAPI-24)
- Circuit breaker pattern for AI service resilience (DEBT-21)
- Health check endpoint for service monitoring (DEBT-22)
- Request tracing with correlation IDs (DEBT-23)
- Cache persistence for improved performance (DEBT-24)
- Graceful degradation when AI unavailable (DEBT-25)
- Comprehensive tool documentation (119 tools across 17 categories)
- Configuration guide and troubleshooting documentation
- Publication scripts and workflows for npm

### Changed
- Upgraded MCP SDK from 1.12.0 to 1.25.3 (MCP-01 to MCP-15)
- Decomposed ProjectManagementService into 6 focused services (DEBT-01 to DEBT-07)
- All tools now have behavior annotations and output schemas
- Improved type safety throughout codebase (DEBT-08 to DEBT-13)
- Enhanced error handling with MCP-compliant error codes
- Updated package.json for npm publication
  - Added proper author information
  - Fixed repository, homepage, and bugs URLs
  - Added files field to control package contents
  - Added publishConfig for public access
  - Added funding information

### Fixed
- Test suite stabilization with proper credential guards (DEBT-14 to DEBT-20)
- Type assertion issues replaced with proper type guards
- E2E test reliability improvements (PROD-01 to PROD-03)
- Fixed E2E tool discovery to use MCP SDK properly

## [0.1.0] - 2025-05-21

### Added
- Initial implementation of MCP server for GitHub Projects
- Stdio transport support
- Core tools:
  - create_project
  - get_project
  - create_milestone
  - plan_sprint
  - get_milestone_metrics
  - create_roadmap
- Basic project structure with Clean Architecture
- GitHub API integration via Octokit
- Tools validated with Zod schemas
- Test suite with Jest
- Basic documentation

### Changed
- None (initial release)

### Fixed
- None (initial release)
