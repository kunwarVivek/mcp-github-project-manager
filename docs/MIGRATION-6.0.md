# Migrating from 5.x to 6.0

6.0.0 is a breaking release: new environment variable names, a strict tool contract, a stricter work loop and one fewer tool. This guide lists every change that can break a 5.x deployment or client, each with a before and after. The full release notes are in the [CHANGELOG](../CHANGELOG.md#600---2026-12-07); the per-action reference is [TOOLS.md](TOOLS.md).

> `submit_work_product` is an `agent_work` action from 7.0 on (it was `agent_manage` in 6.x); the calls below use its current home.

The surface grows from 21 tools / 175 actions to 21 tools / 195 actions (`manage_iterations` is gone, `insights` is new).

## Checklist

1. Rename the `WEBHOOK_*` HTTP variables ([below](#1-environment-variables)); remove `AGENT_STALE_AFTER_MINUTES`.
2. Replace `manage_iterations` calls with `manage_sprints` ([below](#31-manage_iterations-is-now-manage_sprints)).
3. Send every task id as the issue number string (`"42"`, not `"issue-42"`).
4. Remove parameters the tool no longer declares; strict inputs refuse them.
5. Read lists as `ListResult` and mutations as `ActionOutcome` ([below](#2-the-tool-contract)).
6. Decide whether you keep the strict review and linked-PR gates ([below](#4-the-work-loop)).
7. Replace outbound `webhook` event subscriptions ([below](#6-events)).
8. New remote `/mcp` deployments: the agents a caller acts as must be registered by its principal, or the principal must be listed in `REMOTE_ORCHESTRATOR_PRINCIPALS` ([below](#5-remote-identity)).
9. Node must be `>=22.15.0`.

## 1. Environment variables

The webhook-only listener is now the single HTTP listener (`HttpServer`). Its settings govern every HTTP route (`/webhooks`, `/events/*`, `/mcp`, `/a2a`, `/agui`, `/api/v1`, `/ui`, `/health`). There are no aliases: a 5.x name is ignored in 6.0.

| 5.x | 6.0 | Note |
|---|---|---|
| `WEBHOOK_PORT` | `HTTP_PORT` | default `3001` |
| `WEBHOOK_HOST` | `HTTP_HOST` | default `127.0.0.1`; set `0.0.0.0` inside containers that publish the port |
| `WEBHOOK_TRUSTED_PROXIES` | `HTTP_TRUSTED_PROXIES` | |
| `WEBHOOK_ALLOWED_ORIGINS` | `HTTP_ALLOWED_ORIGINS` | `*` is still refused at startup when inbound auth is configured |
| `WEBHOOK_RATE_LIMIT` | `HTTP_RATE_LIMIT` | per client IP, across every route |
| `WEBHOOK_RATE_WINDOW_MS` | `HTTP_RATE_WINDOW_MS` | |
| `WEBHOOK_TIMEOUT_MS` | `HTTP_TIMEOUT_MS` | streaming routes lift it per connection |
| `AGENT_STALE_AFTER_MINUTES` | removed | now the team policy: `stale.defaultMinutes` / `stale.perRole` ([4](#4-the-work-loop)) |
| `AUDIT_LOG_ENABLED` (default `false`) | default `true` | set `false` to keep the 5.x behaviour |

Unchanged: `WEBHOOK_SECRET`, `WEBHOOK_ALLOW_UNSIGNED`, `AGENT_RECLAIM_ENABLED`, `AGENT_RECLAIM_INTERVAL_MS`, `SSE_ENABLED`, `EVENTS_AUTH_TOKEN`, `OAUTH_*`.

Before:

```bash
WEBHOOK_PORT=3001 WEBHOOK_HOST=0.0.0.0 WEBHOOK_ALLOWED_ORIGINS=https://ui.example.com AGENT_STALE_AFTER_MINUTES=45
```

After:

```bash
HTTP_PORT=3001 HTTP_HOST=0.0.0.0 HTTP_ALLOWED_ORIGINS=https://ui.example.com
```

```json
{"tool": "system", "arguments": {"action": "update_policy", "stale": {"defaultMinutes": 45}}}
```

New settings, all optional (see [CONFIGURATION](CONFIGURATION.md)):

| Variable | Default | Enables |
|---|---|---|
| `MCP_HTTP_ENABLED` | `false` | `POST /mcp`, remote MCP over Streamable HTTP (needs inbound auth) |
| `A2A_ENABLED`, `A2A_PROJECT_ID`, `A2A_TASK_LABEL`, `A2A_PUBLIC_URL` | `false` | A2A v1 adapter; `A2A_PROJECT_ID` is required with `A2A_ENABLED` |
| `AGUI_ENABLED`, `AGUI_DEBOUNCE_MS`, `AGUI_REFRESH_MS`, `AGUI_KEEPALIVE_MS`, `AGUI_MAX_QUEUE` | `false` | `POST /agui` AG-UI stream |
| `DASHBOARD_ENABLED` | `false` | read-only `/api/v1` and the `/ui` dashboard (needs inbound auth) |
| `COPILOT_AGENT_ENABLED` | `false` | `agent_manage delegate_to_copilot` / `copilot_status` |
| `PROJECT_ID`, `INSIGHT_PUSH_INTERVAL_MS` | unset / `0` (off) | the default project for every project-scoped action; the preventive insight push |
| `MCP_READ_ONLY` | `false` | refuse every write and destructive action |
| `MCP_DENY_ACTIONS` | empty | comma-separated `tool.action` or `tool.*` entries to refuse |
| `GITHUB_REPO_ALLOWLIST` | unset | extra `owner/repo` / `owner/*` repositories a call may target |
| `REMOTE_ORCHESTRATOR_PRINCIPALS` | empty | remote principals that may act as any agent ([5](#5-remote-identity)) |

## 2. The tool contract

**Default project.** Set `PROJECT_ID` (a Project v2 node id) and every project-scoped action may omit `projectId`; an explicit one wins. Without it, an omitted `projectId` fails `PROJECT_REQUIRED`. Destructive actions and `manage_project.copy_from_template` always need an explicit `projectId`.

**Strict inputs.** Each action declares its own parameters. An unknown, missing or mistyped parameter is refused before any handler runs; the `isError` result names the field and lists the action's valid parameters. An unknown or missing `action` lists the tool's valid actions. A 5.x call that carried an extra or renamed parameter now fails instead of being ignored.

Before (silently ignored `issueNumber`):

```json
{"tool": "agent_work", "arguments": {"action": "submit_work_product", "agentId": "agent-abc123", "taskId": "issue-42", "issueNumber": 42, "prNumber": 99, "summary": "Login form"}}
```

After:

```json
{"tool": "agent_work", "arguments": {"action": "submit_work_product", "agentId": "agent-abc123", "taskId": "42", "prNumber": 99, "summary": "Login form"}}
```

**Canonical task id.** A task id is the GitHub issue number as a digit string. `issue-42`, `#42` and `042` are rejected with an error naming the expected format; they are not normalised. The same holds for the `prd` of `ai_generate` (`"42"`) and for sprint `issueIds`.

**Lists are `ListResult`.** Every list action takes `limit`, `cursor` and `view` (`summary` default | `detail`) and returns `{items, total?, pageInfo {hasMore, nextCursor?}, truncated, view}`. Pass `pageInfo.nextCursor` back as `cursor`; a cursor is only valid for the action that produced it. The silent caps (issues, milestones, automations, projects) are gone: read `truncated` and `hasMore`.

Example answer:

```json
{"items": [{"number": 42, "title": "Add login form", "status": "open"}], "total": 130, "pageInfo": {"hasMore": true, "nextCursor": "..."}, "truncated": false, "view": "summary"}
```

**Mutations are `ActionOutcome`.** `{ok, code?, state?, data, failures?, nextActions}`. A refusal is `ok: false` with a stable `code` and the result is marked `isError`. A batch with any failed target is `ok: false` with one `{target, reason}` per failure (for example `PARTIAL_FAILURE`, `RECLAIM_PARTIAL`, `CONVERGE_PARTIAL`). `nextActions` are ready-to-send calls. `get` actions still return the entity itself, and a missing entity is an error. See [architecture.md](architecture.md#response-contract-and-calling-conventions).

**Safe writes.** Destructive and bulk actions take `dryRun: true`. AI writers preview unless `apply: true`. `manage_sprints delete` and `manage_project delete` preview with `dryRun`; the sprint delete otherwise needs `confirm: true`.

**Schema versions.** Every tool's `_meta.schemaVersion` is a new MAJOR (for example `agent_work` 4.0.0, `manage_sprints` 3.2.0). Clients that pin 1.0.0 must be updated.

## 3. Tool surface changes

### 3.1 `manage_iterations` is now `manage_sprints`

`manage_iterations` no longer exists; calling it answers JSON-RPC `-32602` ("Tool not found") and the retired granular names (for example `get_iteration_by_date`) answer with their replacement. Every `manage_sprints` action now requires `projectId`: a sprint is an iteration of that project's iteration field and there is no "newest project" fallback.

| 5.x `manage_iterations` | 6.0 `manage_sprints` | Parameter changes |
|---|---|---|
| `get_config` | `get_config` | `fieldId` -> optional `fieldName` |
| `get_current` | `get_current` | `projectId` required; `fieldId` dropped; the sprint goal is `description` |
| `get_items` | `list_items` | `iterationId` -> `sprintId`; pages (`limit`, `cursor`, `view`) |
| `get_by_date` | `find_by_date` | `fieldId` -> optional `fieldName`; none found is `ok: false` `NO_ITERATION_FOR_DATE` |
| `assign_items` | `assign_items` | `iterationId` -> `sprintId`; `fieldId` -> optional `fieldName`; partial failure is `PARTIAL_FAILURE` |

Other `manage_sprints` renames: `goals` -> `description` (the sprint goal), `issueNumbers` -> `issueIds` (digit strings, 1-200). `plan` takes `sprint {title, startDate, endDate, goals}` and `issueIds`, creates the iteration and assigns the issues, and never assigns milestones.

Before:

```json
{"tool": "manage_iterations", "arguments": {"action": "get_by_date", "projectId": "PVT_...", "fieldId": "PVTIF_...", "date": "2026-08-10"}}
{"tool": "manage_sprints", "arguments": {"action": "add_issues", "sprintId": "abc123", "issueNumbers": [42, 43]}}
```

After:

```json
{"tool": "manage_sprints", "arguments": {"action": "find_by_date", "projectId": "PVT_...", "date": "2026-08-10"}}
{"tool": "manage_sprints", "arguments": {"action": "add_issues", "projectId": "PVT_...", "sprintId": "abc123", "issueIds": ["42", "43"]}}
```

A sprint goal is stored as a project status update dated to the sprint (GitHub iterations have no description); one that cannot be saved is `ok: false` `GOAL_NOT_SAVED` or `PARTIAL_FAILURE`, never reported as success.

### 3.2 Removed and renamed actions

| 5.x | 6.0 |
|---|---|
| `system setup_project_fields` | `agent_manage setup_fields` |
| `manage_project setup_agent_fields` | `agent_manage setup_fields` |
| `ai_generate generate_prd` | `ai_generate draft_prd` (preview; `apply: true` stores a `prd` issue) |
| `ai_generate enhance_prd` | `ai_generate revise_prd` (`prd` is the issue number; `apply: true` writes it back) |
| `ai_generate parse_prd` | `ai_generate generate_tasks` (then `materialize_tasks`) |
| `ai_plan generate_roadmap` with `projectId` | `ai_plan plan_project_roadmap` |
| `autoApply` / `autoCreate` on `ai_analyze` / `ai_plan` | `apply` |

Added actions: `insights` (new tool: `list`, `list_all`, `ack`, `snooze`, `unsnooze`), `analytics` briefs (`milestone_health`, `sprint_health`, `release_readiness`, `status_draft`, `sprint_plan_preview`), `agent_work get_my_state`, `agent_manage attention` / `fleet_budget` / `list_work_products` / `release_claim` / `delegate_to_copilot` / `copilot_status`, `system doctor` / `audit_query` / `policy` / `update_policy`.

Before / after for the PRD flow:

```json
{"tool": "ai_generate", "arguments": {"action": "parse_prd", "prdContent": "...", "maxTasks": 30}}
```

```json
{"tool": "ai_generate", "arguments": {"action": "draft_prd", "projectIdea": "...", "projectName": "TaskAI", "author": "ada", "apply": true}}
{"tool": "ai_generate", "arguments": {"action": "generate_tasks", "prd": "42", "maxTasks": 30}}
```

Without an AI provider key every model-backed action answers `AI_UNAVAILABLE` at once (with `meta.degraded: true`); a failed model call is `AI_CALL_FAILED`.

### 3.3 Parameter changes on kept actions

| Action | 5.x | 6.0 |
|---|---|---|
| `agent_work heartbeat` | `status` free text, `blockers` | `status` is `working` or `blocked` (`needs_review` is removed: use `submit_for_review`); `blockers` -> `blockerDescription` |
| `agent_work validate_work_product`, `check_work_status` | `agentId` required | `taskId` only (`check_work_status` also takes `prNumber`) |
| `agent_work reject_task` | `feedback` not required | `feedback` required (`FEEDBACK_REQUIRED`) |
| `agent_work checkout_task` | pool only | also `issueNumber` (claim exactly that issue, or take a rejected task back); the pool is now the open items of `projectId` (else `PROJECT_ID`), never the whole repository, and never an epic/PRD or an issue with open sub-issues |
| `submit_work_product` | `issueNumber` required | removed; `taskId` is the issue number |
| `agent_manage reclaim_stale` | `timeoutMinutes`, default 30 | `staleAfterMinutes`, no default (per-role team policy); `agentIds`, `dryRun` |
| `agent_manage assign_task` | no blocker check | `skipBlocked` (default true) refuses a task with an open blocker (`TASK_BLOCKED`) and one not free on the board (`TASK_NOT_CLAIMABLE`) |
| `agent_manage get_activity` | `agentId` | pages (`limit`, `cursor`, `view`) |
| `insights ack` / `snooze` | n/a | `role` required |
| `agent_manage get_swarm_status` | `{working, idle, blocked, stale, exhausted}` overlapped (an agent could count in several), 30 rows a page, `staleAfterMinutes` default 30 | exclusive counts that sum to `totalAgents` (plus `offline`), rows most urgent first, 10 a page, `staleAfterMinutes` optional (omitted: the role's limit in the team policy); detail rows carry `health` instead of `isStale` / `isBlocked` |
| `agent_manage attention` | `swarm.attention` was an array of all rows | `swarm.attention` is a `ListResult` (`items`, `pageInfo`) paged by `limit` / `cursor`; read `swarm.groups` for counts per reason |

### 3.4 Other behaviour that now differs

- `manage_milestones update` no longer reopens a closed milestone; `manage_issues list` takes a milestone number and maps `none` / `*` to GitHub's has-none / has-any.
- `manage_issues create` stamps its `idempotencyKey` as a hidden marker in the issue body and looks it up before creating, so a retry after a restart finds the existing issue (`replayed: true`).
- `agent_manage deregister` and `cleanup_registry` refuse to remove an agent that holds a claim or has an exhausted budget (`AGENT_HOLDS_CLAIM`, `BUDGET_EXHAUSTED`); `set_budget` keeps `hardStop`, `warningFraction` and `resetPeriod` unless given, and a raise unblocks an exhausted agent.
- Repository-scoped actions take optional `owner` / `repo`; a repository outside `GITHUB_REPO_ALLOWLIST` is `REPO_NOT_ALLOWED`. Agent tools stay single-repository.

## 4. The work loop

The review gate and the PR gate are on by default. 5.x let an agent call `complete_task` directly and submit a work product with no PR.

| Behaviour | 6.0 default |
|---|---|
| `complete_task` | refused with `REVIEW_REQUIRED` while `workLoop.requireReview` is true. The agent calls `submit_for_review`; a **different** agent's `approve_task` closes the issue (`SELF_REVIEW` otherwise). Approve does not merge the PR. |
| `submit_for_review`, `submit_work_product` | need a PR that exists and closes the issue while `workLoop.requireLinkedPr` is true: `PR_REQUIRED`, `PR_NOT_FOUND`, `PR_NOT_LINKED`. `noPrReason` is accepted only when `requireLinkedPr` is off. |
| `reject_task` | requires `feedback` and holds the task for its author for 30 minutes; the author takes it back with `checkout_task {issueNumber: N}` and receives the feedback as `reworkFeedback`. |
| `heartbeat` | `blocked` is written to the board (`agent_status=blocked`); the next `working` beat restores `in_progress`. |
| Stale threshold | per role from the team policy (`stale.perRole`, else `stale.defaultMinutes`, default 30); no environment variable. |

Before (5.x loop):

```json
{"tool": "agent_work", "arguments": {"action": "submit_work_product", "agentId": "agent-abc123", "taskId": "issue-42", "issueNumber": 42, "summary": "done"}}
{"tool": "agent_work", "arguments": {"action": "complete_task", "agentId": "agent-abc123", "taskId": "issue-42", "summary": "done"}}
```

After (6.0 loop):

```json
{"tool": "agent_work", "arguments": {"action": "submit_work_product", "agentId": "agent-abc123", "taskId": "42", "prNumber": 99, "summary": "done"}}
{"tool": "agent_work", "arguments": {"action": "submit_for_review", "agentId": "agent-abc123", "taskId": "42", "summary": "done"}}
{"tool": "agent_work", "arguments": {"action": "approve_task", "reviewerId": "reviewer-1", "taskId": "42", "summary": "LGTM"}}
```

**Turning the gates off** (restores the 5.x shortcut: `complete_task` closes directly and no PR is needed). The policy is stored on the `agent-registry` branch (`ops/policy.json`, [ADR-021](adr/021-team-process-policy-on-the-registry-branch.md)), so it applies to every server instance on the repository:

```json
{"tool": "system", "arguments": {"action": "update_policy", "workLoop": {"requireReview": false, "requireLinkedPr": false}}}
```

Read it with `{"action": "policy"}`. Passing only one of the two fields changes only that gate. Changing the policy needs `contents: write` on the registry branch.

**Claims.** Task claims are arbitrated by the registry branch (`claims.json`, sha compare-and-swap) and the project board is their projection. A claim whose holder is gone (deregistered, or a checkout that died between its board write and its agent update) is freed with `agent_manage release_claim` (`dryRun` lists it first); a claim a registered agent still holds is `CLAIM_HELD`.

## 5. Remote identity

Remote `/mcp` is new in 6.0 (`MCP_HTTP_ENABLED`), so there is nothing to migrate from 5.x; stdio is unchanged. This is the identity rule a remote deployment starts with. A remote caller may act only as agents its principal registered (the agent record stores `ownerPrincipal`). Acting as another principal's agent, or as an agent registered over stdio, is refused `PolicyDenied` (`policy: "agent-ownership"`). Principals listed in `REMOTE_ORCHESTRATOR_PRINCIPALS` (the authenticated `sub`) may act as any agent. A caller using the shared secret (`EVENTS_AUTH_TOKEN`) has the fixed principal `shared-token`; list it in `REMOTE_ORCHESTRATOR_PRINCIPALS` to make that secret an orchestrator. Audit rows now carry both `principal` and the agent id (`actor`).

Granting a principal the right to act as any agent:

```bash
REMOTE_ORCHESTRATOR_PRINCIPALS=orchestrator-service,pm-bot
```

## 6. Events

The outbound `webhook` subscription transport and its `endpoint` are removed (`webhook` and `endpoint` are rejected). `subscribe` takes `filters[]` and `transport` (`sse` default | `internal`); `sse` events are pushed to the connection the same `clientId` opened on `GET /events/stream`. Events are CloudEvents 1.0, `get_recent` / `replay` page with a cursor, and issue / PR events carry `owner/repo#N` as `resourceId` and `subject`.

Before:

```json
{"tool": "manage_events", "arguments": {"action": "subscribe", "eventTypes": ["issue.updated"], "callback": "https://ci.example.com/hook"}}
```

After (open `GET /events/stream?clientId=orchestrator-1` first, with the events credential):

```json
{"tool": "manage_events", "arguments": {"action": "subscribe", "clientId": "orchestrator-1", "filters": [{"resourceType": "issue"}]}}
```

Webhook ingestion (`POST /webhooks/github`) now answers `200` `skipped` for a repository outside the allow-list or an event with nothing to record, and `500` when an event could not be stored (the delivery is not remembered, so GitHub's retry is processed).

## 7. Data migration

None. Nothing in GitHub needs converting.

- The files the server keeps on the `agent-registry` branch (`registry.json`, `claims.json`, `unpaid-debits.json`, `ops/policy.json`, `insights/state.json`, `insights/push-baseline.json`) are created on the first write that needs them; a missing file means the defaults (policy: 30 minutes, review and linked PR required). The branch itself is created as in 5.x.
- Existing agent records in `registry.json` keep working. Task claims are now arbitrated by `claims.json`: finish or release in-flight tasks before upgrading, and free any claim left without a holder with `agent_manage release_claim` (`dryRun` lists it first).
- Project fields (`agent_*`) are provisioned additively by `agent_manage setup_fields` (and on first heartbeat); existing fields are kept.
- Event history and the audit log remain per-instance files. Run one server process per event / audit directory (see the state-of-record map in [architecture.md](architecture.md#state-of-record-map)).
- The audit log is on by default and writes `.mcp-audit/mutations.jsonl` (`AUDIT_LOG_PATH`); the Docker images set a writable `/app/audit`.
- Docker: replace `WEBHOOK_PORT` / `WEBHOOK_HOST` in compose overrides and `.env` files with `HTTP_PORT` / `HTTP_HOST`.
