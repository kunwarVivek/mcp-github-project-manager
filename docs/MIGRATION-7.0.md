# Migrating from 6.x to 7.0

7.0.0 is a breaking release: one action moved between tools, several silent behaviours became typed refusals, GitHub-native dependencies and issue types replace the label emulation, `active` statuses are `open` / `closed`, and the remote surfaces are fenced. This guide lists every change that can break a 6.x deployment or client, each with a before and after. The full release notes are in the [CHANGELOG](../CHANGELOG.md#700---2026-12-18); the per-action reference is [TOOLS.md](TOOLS.md). Coming from 5.x, apply the [6.0 guide](MIGRATION-6.0.md) first.

The surface grows from 21 tools / 195 actions to 21 tools / 210 actions (`agent_work` gains `submit_work_product` and `withdraw_submission`, `agent_manage` loses `submit_work_product`, `analytics` gains 12 briefs, `system` gains `setup_readiness` and `audit_summary`; no tool is added or removed).

## Checklist

1. Call `submit_work_product` on `agent_work`, not `agent_manage` ([1.1](#11-submit_work_product-moved-to-agent_work)).
2. Read `status` as `open` / `closed` for issues and milestones ([4](#4-status-is-open-or-closed)).
3. Handle the new typed refusals: `LABEL_NOT_FOUND`, `UNKNOWN_ISSUE_TYPE`, `MILESTONE_HAS_OPEN_ITEMS`, `SPRINT_NOT_FOUND`, `STATUS_UPDATE_NOT_FOUND`, `DRAFT_NOT_FOUND`, `LABEL_EXISTS`, `POLICY_INVALID`, `DEBITS_UNSETTLED` ([2](#2-typed-refusals-instead-of-silent-drops-and-protocol-errors)).
4. Stop reading `blocked-by:#N` and `type:*` labels and the `source` field of dependency / issue-type results; use github.com ([3](#3-native-dependencies-and-issue-types-only)).
5. Pass `projectId` to `insights unsnooze` (or set `PROJECT_ID`) ([5](#5-insight-state-is-per-project)).
6. Remove `AUTO_DEPENDENCY_DETECTION` and `DEFAULT_COMPLEXITY_THRESHOLD`; fix every `MCP_DENY_ACTIONS` entry that names an unknown tool or action, or the server will not start ([7](#7-environment-variables)).
7. Remote `/mcp` deployments: check the identity, project-fence, budget and scope rules ([8](#8-security-changes-that-can-break-a-client)).
8. Contributors: the `test:e2e:*:real` scripts and the credential-gated vitest suites are gone; the seed is the real-API regression suite ([9](#9-data-migration-and-tooling)).

## 1. Tool surface changes

### 1.1 `submit_work_product` moved to `agent_work`

`submit_work_product` is an `agent_work` action, so a worker's whole loop (register, checkout, heartbeat, submit, review) fits the `worker` preset. There is no alias: `agent_manage submit_work_product` is refused by the strict `action` check, which lists the tool's valid actions. Parameters are unchanged.

Before (6.x):

```json
{"tool": "agent_manage", "arguments": {"action": "submit_work_product", "agentId": "agent-abc123", "taskId": "42", "prNumber": 99, "summary": "Login form"}}
```

After:

```json
{"tool": "agent_work", "arguments": {"action": "submit_work_product", "agentId": "agent-abc123", "taskId": "42", "prNumber": 99, "summary": "Login form"}}
```

### 1.2 Role presets and the calls a role is told to make

Every next call an insight, brief or prompt gives a role now names a tool in that role's `MCP_TOOL_PRESET`. To make that possible:

- `pm` and `orchestrator` add `manage_prs` (`pm` also adds `agent_manage`); `orchestrator` adds `analytics`; `exec` adds only `manage_prs`.
- An exec's budget and blocker calls go through `analytics` (`exec_summary`, `critical_path`, `bottlenecks`) and `insights`.
- `budget_burn_risk` reaches a worker with `agent_work get_my_state`; the orchestrator and EM get the budget calls.
- Release readiness and the critical path no longer link single issues through `manage_issues`.

A client that follows `nextActions` needs no change. A client with a hard-coded preset list should re-read [TOOLS.md](TOOLS.md#tool-presets). `tools/list` sizes are now about 39 KB for `worker` and 166 KB for `all`.

### 1.3 Result shapes

| Action | 6.x | 7.0 |
|---|---|---|
| `manage_issues reprioritize_sub_issue` | failed (it asked GitHub for a field that does not exist) | returns `{issue}`, the parent (GitHub's payload carries no sub-issue); without `afterIssueNumber` the sub-issue moves to the top |
| `system health_check` | had a `cache` section | no cache section (there is no resource cache) |
| enhanced tasks (`enhancedAcceptanceCriteria`) | a bare array | `{criteria: [...]}` |
| `github://projects` resource | a bare array | `{items, truncated, omittedOutsideFence?}` ([8.4](#84-projects-are-owner-fenced)) |

### 1.4 `_meta.schemaVersion`

Clients that pin schema versions must re-pin. Majors moved for `manage_issues`, `ai_analyze` and `agent_manage`:

| Tool | 6.0.0 | 7.0.0 |
|---|---|---|
| `manage_issues` | 2.2.0 | 3.1.0 |
| `ai_analyze` | 3.2.0 | 4.0.0 |
| `agent_manage` | 3.3.0 | 4.0.0 |
| `agent_work` | 4.1.0 | 4.3.0 |
| `system` | 3.1.0 | 3.4.0 |
| `insights` | 2.2.0 | 2.5.0 |
| `analytics` | 2.1.0 | 2.3.0 |
| `manage_sprints` | 3.3.0 | 3.4.0 |
| `manage_events` | 3.0.0 | 3.1.0 |
| `manage_project`, `manage_milestones`, `ai_generate` | 2.2.0 | 2.3.0 |

Other tools are unchanged.

## 2. Typed refusals instead of silent drops and protocol errors

A call that 6.x dropped silently, or answered with a JSON-RPC protocol error, is now an `isError` result with `ok: false`, a stable `code`, a hint and `nextActions`. A client that treated "no error" as success must read `ok`.

| Call | 6.x | 7.0 |
|---|---|---|
| `manage_issues create` / `update` with a label that is not in the repository | the label was dropped, the call looked successful | `ok:false` `LABEL_NOT_FOUND`; the written issue is in `data`, one `failures[]` entry per missing label, next action `manage_labels create` |
| `manage_issues create` / `update` with an unknown issue `type` | `create` wrote the issue, then answered `ISSUE_TYPE_NOT_SET` | `ok:false` `UNKNOWN_ISSUE_TYPE` **before anything is written**, with the repository's available types (next: `list_issue_types`). `ISSUE_TYPE_NOT_SET` now only means the type write failed after the issue exists |
| `manage_milestones update` closing a milestone that has open items | closed it | `ok:false` `MILESTONE_HAS_OPEN_ITEMS` unless `confirm: true`; `dryRun: true` previews the open issues |
| `manage_sprints` action on an unknown sprint id | protocol error (all but `delete` answered the generic not-found) | `ok:false` `SPRINT_NOT_FOUND` with a hint and a `list` next action, for `get_metrics`, `list_items`, `update`, `add_issues`, `remove_issues`, `delete`, `assign_items` |
| unknown status update, unknown draft, existing label | protocol error | `STATUS_UPDATE_NOT_FOUND`, `DRAFT_NOT_FOUND`, `LABEL_EXISTS` |
| `system update_policy` with an invalid patch | protocol error | `ok:false` `POLICY_INVALID` naming the field; nothing is changed |
| any unknown id | protocol-level `-32001` / `-31002` | typed `NOT_FOUND` (`isError`, `state.hint` naming the id, `nextActions`) on every tool |
| `agent_manage deregister` while the agents owe unpaid AI debits that cannot be settled | removed them | refused `DEBITS_UNSETTLED` |
| a GitHub 422 or GraphQL `UNPROCESSABLE` / `VALIDATION` error | internal error | `VALIDATION_FAILED` with a hint |
| a foreign-repository node id refused by `GITHUB_REPO_ALLOWLIST` inside a service call | protocol error | `REPO_NOT_ALLOWED` with the allowed repositories |
| a write whose connection drops after it may have been sent | "never reached GitHub" | `GITHUB_OUTCOME_UNKNOWN`: read the resource back before retrying |
| GitHub unreachable (DNS, refused, TLS) | "GitHub server error (500)" after a long wait | `GITHUB_UNREACHABLE` after one quick retry; every request has a deadline (`GITHUB_REQUEST_TIMEOUT_MS`, default 20 s) |

Before:

```json
{"tool": "manage_issues", "arguments": {"action": "create", "title": "Fix login", "labels": ["bug", "no-such-label"]}}
```

6.x answered success with only `bug` set. After, the issue is written with `bug`, and the answer is `ok: false`:

```json
{"ok": false, "code": "LABEL_NOT_FOUND", "data": {"issue": {"number": 42}}, "failures": [{"target": "no-such-label", "reason": "..."}], "nextActions": [{"tool": "manage_labels", "arguments": {"action": "create", "name": "no-such-label"}}]}
```

Closing a milestone with open items:

```json
{"tool": "manage_milestones", "arguments": {"action": "update", "milestoneId": "7", "state": "closed", "dryRun": true}}
{"tool": "manage_milestones", "arguments": {"action": "update", "milestoneId": "7", "state": "closed", "confirm": true}}
```

Other behaviour that now differs:

- `manage_prs merge` on an already-merged pull request is refused `NOT_MERGEABLE` (naming its merge commit) instead of reporting a fresh merge.
- `manage_issues remove_blocker` for a blocker that is not there is `DEPENDENCY_NOT_FOUND`; a dependency GitHub rejects (cycle, self-block, duplicate) is `VALIDATION_FAILED` with a `list_dependencies` next call.
- A sprint's `endDate` is its last day, inclusive; read back it is the last instant of that day. A one-day sprint is accepted, an end before the start is refused, and a short sprint is no longer stretched to 7 days.
- `manage_milestones` create / update accept the date-only `dueDate` (`2026-03-31`).
- An idempotent replay (`idempotencyKey`) answers the original outcome with `replayed: true`.
- `ai_analyze` caps candidate and batch sizes at 200 and grounds suggestions in the repository (its labels, its 200 most recent issues).

## 3. Native dependencies and issue types only

Issue types, sub-issues and blocking dependencies are GitHub's native fields, for personal and organization repositories alike ([ADR-023](adr/023-github-com-native-only.md)). The server supports github.com only.

- The label emulation (`blocked-by:#N`, `type:*`) is removed for reads and writes. Labels written by 6.x stay on the issues but nothing reads them; convert them with `manage_issues add_blocker` and `update ... type`.
- A GraphQL schema error surfaces instead of falling back to labels.
- Dependency and issue-type results no longer carry `source`.

Before (6.x):

```json
{"tool": "manage_issues", "arguments": {"action": "list_dependencies", "issueId": "42"}}
```

answered edges from both native links and `blocked-by:#N` labels, each result carrying `source` (`native` or `label`). After, the same call lists only native edges (`blocked_by`, `blocking`) with no `source`, and a blocker and a type are recorded natively:

```json
{"tool": "manage_issues", "arguments": {"action": "add_blocker", "issueId": "42", "blockingIssueId": "17"}}
{"tool": "manage_issues", "arguments": {"action": "update", "issueId": "42", "type": "Bug"}}
```

## 4. `status` is `open` or `closed`

| Where | 6.x | 7.0 |
|---|---|---|
| issue `status` in results | `active` / `closed` | `open` / `closed`, the words the `manage_issues list` filter and `update` take |
| milestone `status` in results | `active` / `closed` | `open` / `closed`, the words the `manage_milestones list` filter and `state` take; a closed milestone is never `isOverdue` |
| AI triage proposals | `active` allowed | only `open` / `closed` |

Sprint status (`planned`, `active`, `completed`) is unchanged.

Before:

```json
{"number": 42, "title": "Add login form", "status": "active"}
```

After:

```json
{"number": 42, "title": "Add login form", "status": "open"}
```

## 5. Insight state is per project

Acks, snoozes and first-seen times are kept per project in `insights/<projectKey>/state.json` on the `agent-registry` branch. The old shared `insights/state.json` is read once and copied on the first write, so existing acks survive. `insights unsnooze` therefore needs a project: pass `projectId`, or set the server's `PROJECT_ID`. Without either it fails `PROJECT_REQUIRED`.

Before:

```json
{"tool": "insights", "arguments": {"action": "unsnooze", "insightId": "agent_stale:agent:agent-abc123", "role": "pm"}}
```

After:

```json
{"tool": "insights", "arguments": {"action": "unsnooze", "insightId": "agent_stale:agent:agent-abc123", "role": "pm", "projectId": "PVT_..."}}
```

Acks now expire after `insights.ackTtlHours` (default 168) or the caller's `ttlHours`.

## 6. AI changes

- `agent_work get_task_context` and `checkout_task` with `strategy: "ai"` go through the AI budget gate (set `AGENT_AI_CONTEXT=false` to skip the AI enrichment). A remote caller may need to pass `agentId` so the spend has an owner; without a registered agent the call is refused `AgentIdRequired` (next call: `agent_work register`).
- Tokens spent by an AI call that throws or times out are debited to the agent's budget.
- SDK retries are off and calls are not retried on 4xx, an open circuit or sampling; each provider has its own breaker with failover.
- Task dependencies from the model are validated (unknown ids and cycles are refused) instead of guessed from keywords.
- `materialize_tasks` repairs partial runs: re-send the call in `nextActions` and only the missing pieces are written.

## 7. Environment variables

Removed:

| Variable | Replacement |
|---|---|
| `AUTO_DEPENDENCY_DETECTION` | none: dependency validation always runs |
| `DEFAULT_COMPLEXITY_THRESHOLD` | none: it was never applied |

Behaviour change at startup: every `MCP_DENY_ACTIONS` entry is checked against the registered tools. An entry naming an unknown tool or action stops the server with `Invalid MCP_DENY_ACTIONS entry "...": unknown tool ...` (a typo used to disable the guard silently). `a2a.send_message`, `a2a.cancel_task` and `a2a.*` are valid.

Before:

```bash
MCP_DENY_ACTIONS=manage_milestone.delete,manage_releases.*
```

After (the first entry named a tool that does not exist):

```bash
MCP_DENY_ACTIONS=manage_milestones.delete,manage_releases.*
```

New settings, all optional (see [CONFIGURATION](CONFIGURATION.md)):

| Variable | Default | Purpose |
|---|---|---|
| `AGENT_REGISTER_BUDGET_CAP_TOKENS` | `500000` | most tokens a non-orchestrator remote caller may grant a new agent with `register budgetTokens` |
| `PRINCIPAL_BUDGET_TOKENS` | 4 x the cap | aggregate AI budget of one remote principal |
| `PRINCIPAL_MAX_AGENTS` | `10` | most live agents one remote principal may own |
| `DASHBOARD_WRITE_SCOPE` | `dashboard:write` | OAuth scope the dashboard insight writes need |
| `INSIGHT_PUSH_INTERVAL_MS` | `300000` when `PROJECT_ID` is set | the insight push is now on by default (was off); `0` turns it off. `INSIGHT_PUSH_MIN_SEVERITY` (default `high`) sets what it announces |
| `HISTORY_DIGEST_INTERVAL_MS` | `3600000` | daily project digest on the registry branch; `0` off |
| `GITHUB_REQUEST_TIMEOUT_MS` | `20000` | deadline of one GitHub request; `GITHUB_REQUEST_TRACE=1` logs each request's latency |
| `SHUTDOWN_DEADLINE_MS` | `10000` | overall budget of a graceful shutdown |
| `AGENT_AI_CONTEXT` | enabled | `false` skips AI enrichment in `get_task_context` |
| `CLAUDE_CLI_PATH`, `CODEX_CLI_PATH`, `AI_CLI_TIMEOUT_MS`, `AI_CLI_MAX_CONCURRENCY`, `CLAUDE_CODE_OAUTH_TOKEN` | | `AI_<ROLE>_PROVIDER=claude-cli` / `codex-cli` ([CONFIGURATION](CONFIGURATION.md#subscription-ai-through-a-local-cli-claude-cli-codex-cli)) |

The `claude` and `codex` CLI providers run with an allow-listed environment: `GITHUB_TOKEN`, `GH_TOKEN`, other providers' keys and `SECRETS_DIR` are no longer passed to the child. A wrapper script that relied on them must read them another way.

## 8. Security changes that can break a client

These tighten remote surfaces. A stdio-only deployment is affected only by 8.2 (budgets), 8.4 and 8.7 where noted.

### 8.1 Identity of a remote caller

- **Unauthenticated callers are `anonymous`.** A remote `/mcp` caller on a server running without inbound auth (the `EVENTS_ALLOW_UNAUTHENTICATED=true` dev opt-out) is the `anonymous` principal. It was gated as the stdio operator, so it could act as any agent and call `set_budget`. Now it owns only the agents it registers and is subject to every principal limit. Do not list `anonymous` in `REMOTE_ORCHESTRATOR_PRINCIPALS`; configure inbound auth instead.
- **OAuth JWTs need `sub`.** A token without a `sub` claim is rejected `401`. Configure the issuer to emit it; `sub` is the principal and the audit actor.
- **Same-origin shortcut.** A browser request whose `Origin` equals its `Host` is allowed without `HTTP_ALLOWED_ORIGINS` only when the host is loopback, `HTTP_HOST`, or the host of `A2A_PUBLIC_URL` / `OAUTH_RESOURCE_URL`. A dashboard served on another hostname (a reverse proxy) needs that hostname in `HTTP_ALLOWED_ORIGINS` or in one of those URLs.
- **Resources.** `github://agents`, `github://attention/*` and the project, sprint and milestone resources honour the connection's tool preset and the ownership rule: a remote caller sees only its own agents and digests. A worker reads `github://attention/worker/{agentId}`; the bare worker digest carries no insights.
- **`WEBHOOK_SECRET` is re-read per delivery**, so rotating the `SECRETS_DIR` file needs no restart.

### 8.2 Budgets

- `agent_manage set_budget` is for orchestrator principals and the local stdio operator; any other remote caller gets `PolicyDenied`.
- `register` always writes an explicit budget for a root agent, capped by `AGENT_REGISTER_BUDGET_CAP_TOKENS` for a non-orchestrator remote caller. `budgetTokens` applies only to a **new** identity; re-registering resumes the record with its spend.
- **Per-principal budget.** A remote principal's AI calls are refused `PRINCIPAL_BUDGET_EXHAUSTED` once all its agents, deregistered ones included, have spent `PRINCIPAL_BUDGET_TOKENS` in the budget period. Registering a new identity beyond `PRINCIPAL_MAX_AGENTS` live agents is refused `PRINCIPAL_AGENT_LIMIT` (resume an identity by name, or `deregister` one). Orchestrator principals and stdio are exempt. Registering fresh identities no longer yields fresh budgets.
- The budget gate binds the calling agent server-side, reserves in-flight spend so concurrent calls cannot overrun a hard stop, and fails closed (`BudgetUnverified`, `AgentIdRequired`) when the registry cannot be read or an AI-spending remote principal has no registered agent.

Before (a fleet that registers a fresh agent when one hits its hard stop):

```json
{"tool": "agent_work", "arguments": {"action": "register", "name": "worker-2", "budgetTokens": 5000000}}
```

After: the budget is capped at `AGENT_REGISTER_BUDGET_CAP_TOKENS`, and the principal's total is bounded by `PRINCIPAL_BUDGET_TOKENS`. Give a bigger ceiling to a trusted principal by listing it in `REMOTE_ORCHESTRATOR_PRINCIPALS`, or raise the two variables:

```bash
AGENT_REGISTER_BUDGET_CAP_TOKENS=1000000 PRINCIPAL_BUDGET_TOKENS=8000000
```

### 8.3 Read-only mode and the deny list

- `PolicyDenied` is answered **before** the arguments are validated, so a refused write with invalid arguments is `PolicyDenied`, not a validation error.
- **A2A policy.** A2A `SendMessage` and `CancelTask` obey `MCP_READ_ONLY` and `MCP_DENY_ACTIONS` (`a2a.send_message`, `a2a.cancel_task`) and are audited, with the A2A user as actor. A client that wrote through A2A on a read-only server is now refused (JSON-RPC unsupported-operation error naming the setting).

### 8.4 Projects are owner-fenced

A `projectId`, or the `owner` / `org` given to `manage_project`, owned outside `GITHUB_OWNER` and the owners in `GITHUB_REPO_ALLOWLIST` is refused `PROJECT_NOT_ALLOWED`: an error result on MCP tools, HTTP `403` on the dashboard API and the AG-UI stream. `manage_project copy_from_template` into a foreign `targetOwner` is refused too. `GITHUB_REPO_ALLOWLIST` also applies to calls that address a foreign repository by node id.

Project lists (`manage_project list`, `github://projects`, the dashboard switcher) leave such projects out and mark the page `truncated`. `system doctor` warns when `PROJECT_ID` or `A2A_PROJECT_ID` is outside the fence. To allow another owner, add `owner/*` to `GITHUB_REPO_ALLOWLIST` and restart.

Before (`github://projects`):

```json
[{"id": "PVT_...", "title": "Roadmap"}]
```

After:

```json
{"items": [{"id": "PVT_...", "title": "Roadmap"}], "truncated": true, "omittedOutsideFence": 2}
```

`omittedOutsideFence` counts the fenced-out projects without naming them and appears only when some were omitted.

### 8.5 Dashboard writes need a write scope

With OAuth, insight acknowledge, snooze and unsnooze (`POST /api/v1/...`) need `DASHBOARD_WRITE_SCOPE` (default `dashboard:write`) on top of the read scopes. A token without it gets `403` `INSUFFICIENT_SCOPE` with an RFC 6750 `WWW-Authenticate` challenge, and nothing is written. The shared `EVENTS_AUTH_TOKEN` keeps write access. Add the scope to the dashboard client's token request.

### 8.6 HTTP hardening

- The dashboard UI is served with a strict Content-Security-Policy (`script-src 'self'`, `frame-ancestors 'none'`); a page that embeds or injects inline scripts into it stops working.
- Every HTTP response sends `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`; non-UI responses default to `Cache-Control: no-store`.
- Webhook signatures are verified over the raw request bytes. Only failed deliveries (bad signature, wrong content type, oversize, unparseable body) count against the per-IP limit, which answers `429` before the HMAC once exceeded; valid deliveries are never throttled, and a signed delivery the server cannot use is `200 {skipped}`.
- Event subscriptions honour `expiresAt` and are capped at 50 per client (`SUBSCRIPTION_LIMIT`).

### 8.7 Agent loop invariants

- A task with a live claim never re-enters the pool; a task in review is never reclaimed; a reviewer cannot be the submitter or in its subagent tree; approve re-checks that the PR is open (`PR_CLOSED`); a PR closed unmerged is refused `PR_CLOSED` on submit.
- `release_task` refuses a submitted task (`CLAIM_HELD`; next call `withdraw_submission`). `withdraw_submission` also ends a submission whose issue or board item is gone.
- `register` resumes an identity after a restart and refuses a second live process using the same name with `AGENT_KEY_IN_USE`.
- Policy `workLoop.reviewerRoleRequired` (off by default) refuses verdicts from non-reviewers (`NOT_A_REVIEWER`).

## 9. Data migration and tooling

None is required. Nothing in GitHub needs converting.

- New files on the `agent-registry` branch are created on the first write that needs them: `insights/<projectKey>/state.json` (seeded once from `insights/state.json`), `history/<projectKey>/<YYYY-MM>.jsonl` (daily digests), `calibration/estimates.json` (estimate-vs-actual records), and `insights/push-baseline.json`. Existing `registry.json`, `claims.json`, `unpaid-debits.json` and `ops/policy.json` keep working. See the [state-of-record map](architecture.md#state-of-record-map).
- Board fields: `agent_started_at` and `Status Entered At` are provisioned additively (`agent_manage setup_fields`, or the next checkout). Items claimed before the field existed fall back to their claim time for cycle-time measures.
- Registry writes are replayed after a GitHub 5xx and commit claim and agent record together; an in-flight claim from 6.x needs no action.
- The insight push is on by default when `PROJECT_ID` is set, so an event stream subscriber starts receiving `insight.raised` / `insight.worsened` / `insight.resolved`, plus `agent.heartbeat` and `agent.deregistered`. Filter by `type` or set `INSIGHT_PUSH_INTERVAL_MS=0`.
- Docker: Node 26 (`node:26-slim`) is the base image; the `engines` floor stays `>=22.15.0`. Compose profile `platform` runs every surface and `seed-remote` runs the seed over Streamable HTTP.
- Contributors: the credential-gated real-API vitest suites and their `test:e2e:*:real` and tier scripts are removed. Use `GITHUB_TOKEN=$(gh auth token) pnpm run seed:smoke` (or `pnpm run seed`) against a scratch repository.
