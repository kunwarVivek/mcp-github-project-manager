# MCP Tools Reference

This document provides comprehensive documentation for the <!-- count:tools -->21<!-- /count --> compound MCP tools exposed by the MCP GitHub Project Manager. Each compound tool groups related actions behind a single `action` parameter, reducing tool-selection overhead for AI agents while preserving full access to all <!-- count:actions -->210<!-- /count --> underlying operations.

> This file is the **reference** for the tool surface. The README links here rather
> than duplicating it.
>
> How tools are called (strict per-action inputs, `owner`/`repo` scoping, `dryRun` / `apply`,
> `idempotencyKey`) and what they answer (`ListResult`, `ActionOutcome`, `nextActions`, error
> codes) is defined once in
> [architecture.md, Response contract and calling conventions](architecture.md#response-contract-and-calling-conventions).
> The tables below list only each action's parameters.

## Overview

| Metric | Value |
|--------|-------|
| Compound Tools | <!-- count:tools -->21<!-- /count --> |
| Total Actions | <!-- count:actions -->210<!-- /count --> |
| MCP SDK | `@modelcontextprotocol/server` v2 (2026-07-28 spec) |
| All tools have | Behavior annotations, an `action` parameter, and a JSON Schema input |

### Design: Progressive Disclosure

MCP clients see <!-- count:tools -->21<!-- /count --> tools. Each tool accepts an `action` string that routes to the appropriate internal executor. Use `discover_tools` to explore available actions at runtime.

### Progress Notifications

Long bulk writes (`ai_generate materialize_tasks`, `ai_analyze triage_all` and bulk enrichment, `ai_plan` roadmap apply) emit MCP `notifications/progress` (at most four per second, `progress` strictly increasing) when the request carries `_meta.progressToken`. Send a token and set `resetTimeoutOnProgress` (SDK: `onprogress` plus `resetTimeoutOnProgress: true`) so the request timeout restarts on each notification; without a token nothing is sent.

### Behavior Annotations

Annotations are declared **per tool**, not per action — a tool that mixes reads
and writes is annotated for the strongest behaviour it allows.

| Annotation | Meaning | Tools |
|------------|---------|-------|
| `readOnlyHint: true` | The tool only reads | `discover_tools`, `analytics` |
| `destructiveHint: true` | The tool can permanently delete data | `manage_project`, `manage_issues`, `manage_prs`, `manage_milestones`, `manage_automation`, `manage_branches`, `manage_releases`, `manage_workflows`, `agent_manage` |
| `idempotentHint: true` | Safe to retry | `discover_tools`, `system`, `analytics` |
| `openWorldHint: true` | Makes external calls | every tool that talks to GitHub or an AI provider |

### Error Semantics

A tool that runs and fails returns `{ content, isError: true }` — the model sees
the failure and can recover from it. The stable error code is carried in
`_meta.error`. This covers invalid arguments (field-level messages), GitHub API
errors (401/403/404/422/rate-limit/5xx mapped to actionable text) and an
exhausted agent token budget (`BudgetExhausted`, with remaining/limit). A
JSON-RPC error is reserved for protocol faults — calling a tool that does not
exist. Under MCP v2 the server validates arguments against the declared
`inputSchema` **before** the handler runs, so a malformed call never reaches
business logic.

### Cross-Cutting Parameters

| Parameter | Where | Behaviour |
|-----------|-------|-----------|
| `idempotencyKey` | create actions: `manage_issues` (`create`, `add_sub_issue`, `create_draft`, `create_comment`), `manage_milestones` (`create`), `manage_project` (`create_field`), `manage_sprints` (`create`) | A repeat with the same key and the same arguments within 24 h returns the original result flagged `replayed: true` instead of creating a duplicate. The same key with different arguments is rejected. `manage_issues` `create` stamps a hidden marker for the key into the issue body and looks it up before creating, so a replay after a restart (or on another replica) finds the existing issue (`replayed: true`); the in-memory store is only a cache. Other creates recover a summary from the mutation audit log. Ignored by every other action. |
| `projectId` | every project-scoped action that does not take it as a required (req) parameter in its table | Optional: omitted, the server's `PROJECT_ID` is used; with neither the call fails `PROJECT_REQUIRED` (`_meta.error.code`) with a hint naming `PROJECT_ID` / `projectId`. An explicit value wins. Destructive actions (for example `manage_project` `delete`) and `copy_from_template` keep it required. |
| `limit` / `cursor` / `view` | every list action | One paging vocabulary: `pageInfo.nextCursor` of a `ListResult` goes back as `cursor`; see the response contract. |
| `owner` / `repo` | repository-scoped actions of `manage_issues`, `manage_prs`, `manage_milestones`, `manage_labels`, `manage_branches`, `manage_releases`, `manage_workflows`, `manage_sprints` (`create`, `list`, `get_current`, `update`, `add_issues`, `remove_issues`, `get_metrics`, `plan`, `delete`, `list_items`), `ai_analyze` (`enrich_issue`, `enrich_bulk`, `triage_issue`, `triage_all`), `manage_project` (`link_to_repo`, `unlink_from_repo`) | Target a repository other than the configured `GITHUB_OWNER`/`GITHUB_REPO`. A missing `owner` defaults to `GITHUB_OWNER`, a missing `repo` to `GITHUB_REPO`. The repository must be the configured one or match `GITHUB_REPO_ALLOWLIST` (`owner/repo`, `owner/*`); otherwise the call is refused before any request with `isError` and `_meta.error.code` `REPO_NOT_ALLOWED` (plus `repo` and the `allowed` list). One client per repository keeps its own rate-limit budget. `agent_work` / `agent_manage` and `ai_generate` / `ai_plan` stay single-repository (registry, claims, budgets and stored PRDs live on the configured repository) and reject `owner`/`repo`. |
| `confirm` | `manage_sprints` `delete` | Required to be `true`; without it the delete is refused with an explanatory error. |
| `_meta.schemaVersion` | every tool in `tools/list` | Semver of the tool's input contract (per tool, `schema-version.ts`). Pinned by a snapshot test, so a schema change must bump the version. |

### Results

Every result is a JSON object, returned both as text and as `structuredContent`. Three shapes: an **outcome** (`ok`, `data`, `nextActions`; `ok: false` adds a stable `code`, optional `state` and per-target `failures`, and is an `isError` result), a **list** (`items`, `pageInfo`, `truncated`, `view`, optional `total`) and a bare **report**. `tools/list` publishes one compact `outputSchema` per tool: only this envelope, about 270 bytes. The full per-action shape is what the server enforces on every result; ask for it with `discover_tools` `{"tool": …}` or `{"tool": …, "action": …}` (field `output`). A result that does not match its schema is returned as `isError` with code `OutputContractViolation` (the data stays in `content`). Refusals by the server itself (`PolicyDenied`, `BudgetExhausted`, `BudgetUnverified`, `AgentIdRequired`, invalid arguments) are `isError` results with the code in `_meta.error.code` and no `structuredContent`.

### Tool presets

A model pays context for every tool it is listed, whether or not it calls it. `tools/list` is about 166 KB for all <!-- count:tools -->21<!-- /count --> tools; a preset lists only the tools of one role. Select it with `MCP_TOOL_PRESET` (stdio, and the default for remote) or per remote session with `POST /mcp?preset=<name>` (an unknown name is a `400` naming the valid ones). A preset combines with `MCP_TOOL_GROUPS` by intersection. A tool outside the preset is not callable in that session (unknown tool); `discover_tools` is in every preset and describes the tools outside it.

| Preset | Tools | Why | `tools/list` |
|--------|-------|-----|--------------|
| `worker` | `agent_work`, `insights`, `manage_issues`, `manage_prs`, `discover_tools` | claims and delivers tasks, files issues, opens PRs, reads its attention feed | 39 KB |
| `reviewer` | `agent_work`, `manage_prs`, `insights`, `discover_tools` | reviews work (`submit_for_review` / `approve_task` / `reject_task`) and PRs | 24 KB |
| `orchestrator` | `agent_work`, `agent_manage`, `insights`, `analytics`, `manage_issues`, `manage_prs`, `manage_sprints`, `discover_tools`, `system` | runs the fleet (budgets, reclaim, assignment), shapes the backlog, reads the PRs behind stuck reviews and the decision briefs (`capacity`, `assignment_plan`, `agent_scorecards`, `critical_path`, `bottlenecks`, `inflight_etas`, `policy_vs_actual`); `system` for doctor and policy | 82 KB |
| `pm` | `insights`, `analytics`, `manage_project`, `manage_issues`, `manage_prs`, `agent_manage`, `manage_milestones`, `manage_sprints`, `manage_labels`, `manage_releases`, `manage_status_updates`, `ai_generate`, `ai_analyze`, `ai_plan`, `discover_tools` | plans, tracks and reports; reads PRs for release readiness; capacity and budget calls; the AI tools answer `meta.degraded` without a provider key | 126 KB |
| `exec` | `insights`, `analytics`, `manage_prs`, `manage_milestones`, `manage_sprints`, `manage_releases`, `manage_status_updates`, `ai_plan`, `discover_tools` | reads outcomes and risk, reads the PRs that gate a release, drafts status; deliberately lean: spend and blockers come from `analytics` (`exec_summary`, `critical_path`), not `agent_manage` / `manage_issues` | 58 KB |
| `all` (default) | every tool | | 166 KB |

The table lives in `src/infrastructure/tools/compound/tool-presets.ts` ([ADR-022](adr/022-tool-presets-and-listing-size.md)). A size-budget test pins `tools/list` for `worker` (< 60 KB) and `all`.

### Tool Selection via `MCP_TOOL_GROUPS`

The `MCP_TOOL_GROUPS` environment variable controls which compound tools are exposed to the MCP client. It filters by **group name** — not by tool name. Set it to a comma-separated list of group names, or `all` (default) to expose everything.

Available group names: `core`, `ai`, `agents`, `events`, `system`.

> A tool name in `MCP_TOOL_GROUPS` (e.g. `manage_issues`) exposes **nothing** —
> the value must be a group name (`core`, `ai`, `agents`, `events`, `system`).

```bash
# Expose only the core project management group
MCP_TOOL_GROUPS=core

# Expose everything (default)
MCP_TOOL_GROUPS=all
```

`discover_tools` is always available regardless of this setting. Every other
tool — including the `system` tool — is subject to the filter.

| Group | Tools in the group |
|-------|--------------------|
| `core` | `manage_project`, `manage_issues`, `manage_prs`, `manage_milestones`, `manage_sprints`, `manage_labels`, `manage_automation`, `manage_status_updates`, `manage_branches`, `manage_releases`, `manage_workflows`, `analytics`, `insights` |
| `ai` | `ai_generate`, `ai_analyze`, `ai_plan` |
| `agents` | `agent_work`, `agent_manage` |
| `events` | `manage_events` |
| `system` | `system`, `discover_tools` (only `discover_tools` is force-exposed) |

---

## Compound Tools

1. [manage_project](#manage_project) (37 actions)
2. [manage_issues](#manage_issues) (22 actions)
3. [manage_prs](#manage_prs) (7 actions)
4. [manage_milestones](#manage_milestones) (7 actions)
5. [manage_sprints](#manage_sprints) (13 actions)
6. [manage_labels](#manage_labels) (2 actions)
7. [manage_automation](#manage_automation) (3 actions)
8. [manage_events](#manage_events) (3 actions)
9. [manage_status_updates](#manage_status_updates) (3 actions)
10. [ai_generate](#ai_generate) (10 actions)
11. [ai_analyze](#ai_analyze) (8 actions)
12. [ai_plan](#ai_plan) (7 actions)
13. [agent_work](#agent_work) (15 actions)
14. [agent_manage](#agent_manage) (23 actions)
15. [system](#system) (7 actions)
16. [discover_tools](#discover_tools) (meta-tool)
17. [manage_workflows](#manage_workflows) (6 actions)
18. [manage_releases](#manage_releases) (6 actions)
19. [manage_branches](#manage_branches) (4 actions)
20. [analytics](#analytics) (22 actions)
21. [insights](#insights) (5 actions)

---

## manage_project

Manage GitHub Projects v2: projects, fields, views, items, templates and linking. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict, so an unknown parameter is rejected with the list of valid ones. Lists take `limit`, `cursor` and `view` (`summary` default | `detail`) and return a `ListResult` `{items, total?, pageInfo {hasMore, nextCursor?}, truncated, view}`; pass `pageInfo.nextCursor` back as `cursor` for the next page (a cursor is opaque and only valid for the action that produced it). Mutations return an `ActionOutcome` `{ok, code?, state?, data, failures?, nextActions}`; `get` actions return the entity itself and a missing entity is an error.

**Action enum:** `create` | `list` | `get` | `update` | `delete` | `close` | `reopen` | `get_readme` | `update_readme` | `create_field` | `list_fields` | `update_field` | `create_view` | `list_views` | `update_view` | `delete_view` | `add_item` | `remove_item` | `list_items` | `filter_items` | `archive_item` | `unarchive_item` | `update_item_position` | `set_field_value` | `get_field_value` | `clear_field_value` | `mark_as_template` | `unmark_as_template` | `copy_from_template` | `list_templates` | `link_to_repo` | `unlink_from_repo` | `link_to_team` | `unlink_from_team` | `list_linked_repos` | `list_linked_teams` | `set_collaborators`

### Per-Action Parameters

| Action | Effect | Parameters | Result |
|--------|--------|------------|--------|
| `create` | write | `title` (req), `description`, `owner`, `visibility` | Create a project (private by default) for the owner, linked to the configured repository when it belongs to the same owner, and return it |
| `list` | read | `status`, `limit`, `cursor`, `view` | List the repository's projects, newest first, one page at a time (id, number, title, status, url); status is applied while the page is filled |
| `get` | read | `projectId` | Get one project: title, description, status, url, dates |
| `update` | write | `projectId`, `title`, `description`, `visibility` | Change a project's title, description or visibility and return it (close / reopen change its state); no field given is ok:false NOTHING_TO_UPDATE |
| `delete` | destructive | `projectId` (req), `dryRun` | Delete a project and all its items irreversibly; with dryRun:true nothing is deleted and the answer says how many items it holds |
| `close` | write | `projectId` | Close a project (hidden from the active list, kept for reference) and return it |
| `reopen` | write | `projectId` | Reopen a closed project and return it |
| `get_readme` | read | `projectId` | Get a project's README (markdown) |
| `update_readme` | write | `projectId`, `readme` (req) | Replace a project's README |
| `create_field` | write | `projectId`, `name` (req), `type` (req), `options`, `idempotencyKey` | Add a custom field to a project and return it (single_select / multi_select need options); a name already in use is refused by GitHub — list_fields first |
| `list_fields` | read | `projectId`, `view` | List every field of a project (id, name, type; options with view detail); the list is complete |
| `update_field` | write | `projectId`, `fieldId` (req), `name`, `options` | Rename a field and/or replace the options of a single_select field (options REPLACE the current list) and return it |
| `create_view` | write | `projectId`, `name` (req), `layout` | Create a view in a project (layout board, table or roadmap; table when omitted) and return it; GitHub's API cannot set the view's filter or sorting |
| `list_views` | read | `projectId`, `name`, `viewId`, `view` | List a project's views (id, name, layout; filter and grouping with view detail), optionally narrowed by name or id; the list is complete |
| `update_view` | write | `projectId`, `viewId` (req), `name`, `layout` | Rename a view and/or change its layout and return it |
| `delete_view` | destructive | `projectId` (req), `viewId` (req), `dryRun` | Delete a view from a project (items are not affected) |
| `add_item` | write | `projectId`, `contentId` (req), `contentType` (req) | Add an existing issue or pull request to a project and return the item (it can take a few seconds to show up in list_items) |
| `remove_item` | destructive | `projectId` (req), `itemId` (req), `dryRun` | Remove an item from a project (the issue or pull request itself stays) |
| `list_items` | read | `projectId`, `limit`, `cursor`, `view` | List a project's items with their field values, one page at a time (id, title, content type, fields by name) |
| `filter_items` | read | `projectId`, `filter` (req), `limit`, `cursor`, `view` | List a project's items that match status / labels / assignee / type, one page at a time; GitHub cannot filter server-side, so the filter runs on each fetched page and a page may hold fewer than `limit` items while hasMore is true |
| `archive_item` | write | `projectId`, `itemId` (req) | Archive a project item (hidden, recoverable with unarchive_item) |
| `unarchive_item` | write | `projectId`, `itemId` (req) | Restore an archived project item |
| `update_item_position` | write | `projectId`, `itemId` (req), `afterId` | Move an item within a project: after afterId, or to the first position when omitted |
| `set_field_value` | write | `projectId`, `itemId` (req), `fieldId` (req), `value` (req) | Set one field of an item: text/date as a string, number as a number, single_select as the option name or id, multi_select as an array of names or ids, iteration as {iterationId} |
| `get_field_value` | read | `projectId`, `itemId` (req), `fieldId` (req) | Get one field's value of an item (value is null when unset) |
| `clear_field_value` | write | `projectId`, `itemId` (req), `fieldId` (req) | Clear one field's value of an item |
| `mark_as_template` | write | `projectId` | Flag an organization project as a template (user-owned projects cannot be templates) |
| `unmark_as_template` | write | `projectId` | Remove the template flag of an organization project |
| `copy_from_template` | write | `projectId` (req), `targetOwner` (req), `title` (req), `includeDraftIssues` | Create a new project for an organization as a copy of a template project and return it |
| `list_templates` | read | `org`, `limit`, `cursor`, `view` | List an organization's template projects, one page at a time; GitHub lists all projects and templates are picked out of each page, so a page may hold fewer than `limit` while hasMore is true |
| `link_to_repo` | write | `projectId`, `owner`, `repo` | Link a project to a repository (the configured one unless owner/repo are given) and return the repository |
| `unlink_from_repo` | destructive | `projectId` (req), `owner`, `repo`, `dryRun` | Unlink a project from a repository; sprints, issue listing and task checkout find projects through this link |
| `link_to_team` | write | `projectId`, `teamSlug` (req), `org` | Link a project to an organization team and return the team |
| `unlink_from_team` | destructive | `projectId` (req), `teamSlug` (req), `org`, `dryRun` | Unlink a project from an organization team |
| `list_linked_repos` | read | `projectId`, `limit`, `cursor`, `view` | List the repositories a project is linked to, one page at a time |
| `list_linked_teams` | read | `projectId`, `limit`, `cursor`, `view` | List the teams a project is linked to, one page at a time (organization projects only) |
| `set_collaborators` | write | `projectId`, `collaborators` (req), `org` | Grant project roles (ADMIN, WRITER, READER or NONE to revoke) to users and teams; GitHub has no read path for roles, so the answer lists what was granted |

`org` defaults to the configured owner; `owner`/`repo` on `link_to_repo` / `unlink_from_repo` default to the configured repository. Agent field setup (`setup_agent_fields`) is not part of this tool: use `agent_manage` `setup_fields`.

### Field Types and View Layouts

The values below are the ones GitHub's GraphQL API accepts — the tool schemas
enumerate them, so an unsupported value is rejected before the call is made.

**Field types** (`create_field` → `type`):

| Value | GraphQL type | Notes |
|-------|--------------|-------|
| `text` | `TEXT` | Plain text |
| `number` | `NUMBER` | Numeric |
| `date` | `DATE` | `YYYY-MM-DD` |
| `single_select` | `SINGLE_SELECT` | One option; pass `options` |
| `multi_select` | `MULTI_SELECT` | Several options; pass `options` |
| `iteration` | `ITERATION` | Sprint/iteration field |

These are exactly the members of GitHub's `ProjectV2CustomFieldType`. The
other project fields — **Assignees, Labels, Milestone, Repository, Tracked
by, Tracks** — are built-in fields that GitHub adds to every project
itself; the API cannot create them, so they are not offered here.

**View layouts** (`create_view` / `update_view` → `layout`):

| Value | GraphQL layout |
|-------|----------------|
| `board` | `BOARD_LAYOUT` |
| `table` | `TABLE_LAYOUT` |
| `roadmap` | `ROADMAP_LAYOUT` |

These are exactly the members of GitHub's `ProjectV2ViewLayout`. There is no
timeline layout.

### Project Access (`set_collaborators`)

`set_collaborators` sets the role of a project's collaborators through
GitHub's native `updateProjectV2Collaborators` mutation. Each entry names
one actor and the role it should hold:

```json
{"tool": "manage_project", "arguments": {"action": "set_collaborators", "projectId": "PVT_kwDOAB...", "collaborators": [{"userLogin": "octocat", "role": "WRITER"}, {"teamSlug": "platform", "role": "READER"}]}}
```

- `userLogin` or `teamSlug` — exactly one of the two per entry. `org` is the
  organization that owns the team; it defaults to the configured owner.
- `role` — one of `ADMIN`, `WRITER`, `READER`, `NONE`, exactly the members
  of GitHub's `ProjectV2Roles` enum. `NONE` takes the access away.

The roles are exactly the members of GitHub's `ProjectV2Roles` enum, so no
other value is accepted. The answer lists the project's collaborators — the
users and teams that have access — with the role that was granted for the
ones this call touched. GitHub has no read path for collaborator roles
(`ProjectV2` has no `collaborators` field), so a role that was not granted
by this call comes back unknown rather than guessed.

### Views as Server-Side Pools (`list_views`)

`list_views` answers with the configuration GitHub stores for each view:

| Field | GitHub field | Meaning |
|-------|--------------|---------|
| `filter` | `ProjectV2View.filter` | The server-side filter expression the view selects its items with (`null` when the view has none) |
| `groupByFields` | `ProjectV2View.groupByFields` | The names of the fields the view groups by, in order |
| `sortBy` | `ProjectV2View.sortByFields` | The fields the view sorts by, with the direction of each (`ASC` / `DESC`) |
| `visibleFields` | `ProjectV2View.configuration.visibleFields` | The names of the fields the view shows, in configured order |

Because the filter lives in GitHub, a named view is a pool the server
selects from: pass `name` (or `viewId`) to get the configuration of that
one view.

### Examples

```json
// Create a project
{"tool": "manage_project", "arguments": {"action": "create", "title": "Backend API", "owner": "myorg", "visibility": "public"}}

// List active projects, then the next page
{"tool": "manage_project", "arguments": {"action": "list", "status": "active", "limit": 20}}
{"tool": "manage_project", "arguments": {"action": "list", "status": "active", "limit": 20, "cursor": "<pageInfo.nextCursor>"}}

// Preview a delete, then delete
{"tool": "manage_project", "arguments": {"action": "delete", "projectId": "PVT_kwDOAB...", "dryRun": true}}

// Create a custom field
{"tool": "manage_project", "arguments": {"action": "create_field", "projectId": "PVT_kwDOAB...", "name": "Priority", "type": "single_select", "options": [{"name": "P0", "color": "red"}, {"name": "P1", "color": "yellow"}, {"name": "P2", "color": "green"}]}}
```

---

## manage_issues

Manage GitHub issues: CRUD, comments, draft issues, search, sub-issues and blockers. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict, so an unknown parameter is rejected with the list of valid ones. Lists take `limit`, `cursor` and `view` (`summary` default | `detail`) and return a `ListResult` `{items, total?, pageInfo {hasMore, nextCursor?}, truncated, view}`; pass `pageInfo.nextCursor` back as `cursor` for the next page (a cursor is opaque and only valid for the action that produced it). Mutations return an `ActionOutcome` `{ok, code?, state?, data, failures?, nextActions}`; `get` actions return the entity itself and a missing entity is an error.

`issueId` is the issue number as a string (e.g. `"42"`); `issueNumber` actions take a number.

Every issue, comment, sub-issue, dependency and issue-type action takes optional `owner` and `repo` to target another repository (default: the configured one); a repository outside `GITHUB_REPO_ALLOWLIST` is refused with `REPO_NOT_ALLOWED`. `search_advanced` names repositories in its query (`repo:o/r`), and the project-board draft actions are scoped by `projectId`.

**Action enum:** `create` | `list` | `get` | `update` | `search_advanced` | `create_comment` | `update_comment` | `delete_comment` | `list_comments` | `create_draft` | `update_draft` | `delete_draft` | `convert_draft` | `add_sub_issue` | `list_sub_issues` | `get_parent_issue` | `reprioritize_sub_issue` | `remove_sub_issue` | `list_dependencies` | `add_blocker` | `remove_blocker` | `list_issue_types`

### Per-Action Parameters

| Action | Effect | Parameters | Result |
|--------|--------|------------|--------|
| `create` | write | `title` (req), `description`, `milestoneId`, `assignees`, `labels`, `priority`, `type`, `owner`, `repo`, `idempotencyKey` | Create an issue and return it; an unknown `type` is refused before anything is written as ok:false UNKNOWN_ISSUE_TYPE with the available types (nextAction list_issue_types); if the type cannot be set once the issue exists the outcome is ok:false ISSUE_TYPE_NOT_SET with the created issue in data (do not retry the create); a label missing from the repository is not set and is ok:false LABEL_NOT_FOUND with the created issue in data and one failure per label (create it with `manage_labels` `create`) |
| `list` | read | `status`, `milestone`, `labels`, `assignee`, `owner`, `repo`, `sort`, `direction`, `limit`, `cursor`, `view` | List issues, one page at a time, filtered and ordered by GitHub (number, title, status, labels, assignees, milestone); milestone and assignee accept 'none' (has none) and '*' (has any) |
| `get` | read | `issueId` (req), `owner`, `repo` | Get one issue with its body, labels, assignees, milestone and native type/dependencies |
| `update` | write | `issueId` (req), `title`, `description`, `status`, `milestoneId`, `assignees`, `labels`, `type`, `owner`, `repo` | Change an issue and return it; only the fields given change (labels and assignees REPLACE the current set, status closed closes it, milestoneId null removes the milestone); a label missing from the repository is not set and is ok:false LABEL_NOT_FOUND with one failure per label (create it with `manage_labels` `create`); an unknown `type` is refused before anything is written as ok:false UNKNOWN_ISSUE_TYPE with the available types (nextAction list_issue_types); no field given is ok:false NOTHING_TO_UPDATE |
| `search_advanced` | read | `query` (req), `limit`, `cursor`, `view` | Search issues with GitHub's query syntax (AND/OR, qualifiers such as is:open label:bug), one page at a time; the index lags writes by seconds to minutes and returns at most 1000 matches |
| `create_comment` | write | `issueNumber` (req), `body` (req), `owner`, `repo`, `idempotencyKey` | Add a comment to an issue and return it |
| `update_comment` | write | `commentId` (req), `body` (req), `owner`, `repo` | Replace the body of a comment and return it |
| `delete_comment` | destructive | `commentId` (req), `owner`, `repo`, `dryRun` | Delete a comment permanently |
| `list_comments` | read | `issueNumber` (req), `owner`, `repo`, `limit`, `cursor`, `view` | List an issue's comments oldest first, one page at a time (id, author, date, excerpt) |
| `create_draft` | write | `projectId`, `title` (req), `body`, `assigneeIds`, `idempotencyKey` | Create a draft issue on a project board; data carries itemId (PVTI_…, for convert_draft / delete_draft) and draftIssueId (DI_…, for update_draft) |
| `update_draft` | write | `draftIssueId` (req), `title`, `body`, `assigneeIds` | Change a draft issue's title, body or assignees and return it |
| `delete_draft` | destructive | `projectId` (req), `itemId` (req), `dryRun` | Delete a draft issue by removing its project item; an unknown item is ok:false DRAFT_NOT_FOUND (pass a `PVTI_…` id from `manage_project` `list_items`) |
| `convert_draft` | write | `itemId` (req), `owner`, `repo` | Turn a draft issue into a real issue of the repository (title and body are kept) and return the new issue |
| `add_sub_issue` | write | `parentIssueNumber` (req), `subIssueNumber` (req), `replaceParent`, `owner`, `repo`, `idempotencyKey` | Make an existing issue a sub-issue of a parent (both by number); replaceParent moves one that already has a parent |
| `list_sub_issues` | read | `issueNumber` (req), `owner`, `repo`, `limit`, `cursor`, `view` | List a parent issue's sub-issues in order, one page at a time (number, title, state) |
| `get_parent_issue` | read | `issueNumber` (req), `owner`, `repo` | Get the parent of an issue; parent is null when it has none |
| `reprioritize_sub_issue` | write | `parentIssueNumber` (req), `subIssueNumber` (req), `afterIssueNumber`, `owner`, `repo` | Move a sub-issue within its parent's list: after afterIssueNumber, or to the top when omitted; returns the parent `{issue: {id, title}}` (GitHub's payload has no sub-issue); a non-child is ok:false SUB_ISSUE_NOT_FOUND |
| `remove_sub_issue` | destructive | `parentIssueNumber` (req), `subIssueNumber` (req), `owner`, `repo`, `dryRun` | Unlink a sub-issue from its parent (the issue itself stays); an issue that is not a child of that parent is ok:false SUB_ISSUE_NOT_FOUND (see `get_parent_issue`, `list_sub_issues`) |
| `list_dependencies` | read | `issueId` (req), `dependencyDirection`, `owner`, `repo`, `view` | List every blocking edge of an issue: blocked_by = the issues that block it, blocking = the issues it blocks (complete list of GitHub's native dependency edges) |
| `add_blocker` | write | `issueId` (req), `blockingIssueId` (req), `owner`, `repo` | Record that an issue is blocked by another (native 'blocked by' edge) and return the edge; GitHub refuses a cycle, a self-block or an existing edge as ok:false VALIDATION_FAILED (nextActions list the edges) |
| `remove_blocker` | destructive | `issueId` (req), `blockingIssueId` (req), `owner`, `repo`, `dryRun` | Remove a 'blocked by' edge between two issues; removing an edge that is not there is ok:false DEPENDENCY_NOT_FOUND (see `list_dependencies`) |
| `list_issue_types` | read | `owner`, `repo`, `view` | List the native issue types of the repository's owner, user or organization (use a name as `type` in create / update) |

### Examples

```json
// Create an issue
{"tool": "manage_issues", "arguments": {"action": "create", "title": "Fix auth bug", "description": "Users cannot log in", "labels": ["bug"], "assignees": ["dev1"]}}

// List open issues, then the next page
{"tool": "manage_issues", "arguments": {"action": "list", "status": "open", "limit": 50}}
{"tool": "manage_issues", "arguments": {"action": "list", "status": "open", "limit": 50, "cursor": "<pageInfo.nextCursor>"}}

// Add a sub-issue
{"tool": "manage_issues", "arguments": {"action": "add_sub_issue", "parentIssueNumber": 10, "subIssueNumber": 15}}
```

---

## manage_prs

Manage pull requests: create, list, update, merge, and review. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict, so an unknown parameter is rejected with the list of valid ones.

**Action enum:** `create` | `get` | `list` | `update` | `merge` | `list_reviews` | `create_review`

### Per-Action Parameters

| Action | Effect | Parameters | Result |
|--------|--------|------------|--------|
| `create` | write | `title` (req), `head` (req), `base` (req), `body`, `draft`, `owner`, `repo` | `ActionOutcome`: `{ok, data: {number, id, title, state, url}, nextActions}` (next: `get`); `ok:false`: `VALIDATION_FAILED` (e.g. no commits between the branches) |
| `get` | read | `pullNumber` (req), `owner`, `repo` | The pull request in full: `{number, title, state, draft, user, url, body, head, base, merged, updatedAt}` |
| `list` | read | `state` (`open` default \| `closed` \| `all`), `owner`, `repo`, `limit` (1-100, default 30), `cursor`, `view` (`summary` default \| `detail`) | `ListResult`: `items` (`summary`: `{number, title, state, draft, user, url}`; `detail` adds `body, head, base, merged, updatedAt`), `pageInfo {hasMore, nextCursor?}`, `truncated`, `view` |
| `update` | write | `pullNumber` (req), `title`, `body`, `state` (`open` \| `closed`), `owner`, `repo` | `ActionOutcome` with `{number, title, state, url}` (next: `get`) |
| `merge` | destructive | `pullNumber` (req), `mergeMethod` (`merge` default \| `squash` \| `rebase`), `commitTitle`, `commitMessage`, `sha`, `dryRun`, `owner`, `repo` | `ActionOutcome`. Merged: `{dryRun:false, merged:true, sha, message}`. `dryRun:true`: nothing is merged; `{dryRun:true, merged:false, wouldMerge, reasons[], headSha}` and, when `wouldMerge`, a `nextActions` merge call pinned to `headSha`. `ok:false`: `NOT_MERGEABLE` (GitHub refuses: conflicts, draft, required checks or reviews; or the pull request is already merged, the message names its merge commit and nothing is merged again, the same `Already merged.` verdict a `dryRun` gives), `HEAD_CHANGED` (the head no longer matches `sha`) |
| `list_reviews` | read | `pullNumber` (req), `owner`, `repo`, `limit` (1-100, default 30), `cursor`, `view` | `ListResult` of reviews (`summary`: `{id, user, state}`; `detail` adds `body`) |
| `create_review` | write | `pullNumber` (req), `event` (req: `APPROVE` \| `REQUEST_CHANGES` \| `COMMENT`), `body`, `comments`, `owner`, `repo` | `ActionOutcome` with the review (next: `list_reviews`); `ok:false`: `BODY_REQUIRED` (`REQUEST_CHANGES`/`COMMENT` with neither body nor comments), `REVIEW_REJECTED` (GitHub refuses, e.g. approving your own pull request) |

Every action takes optional `owner` and `repo` (default: the configured repository; outside `GITHUB_REPO_ALLOWLIST` is refused with `REPO_NOT_ALLOWED`).

Pass `pageInfo.nextCursor` back as `cursor` to get the next page; a cursor is opaque and only valid for the action that produced it. An `ok:false` result carries GitHub's explanation in `state.message`.

### Examples

```json
// Create a PR
{"tool": "manage_prs", "arguments": {"action": "create", "title": "Add login form", "head": "feat/login", "base": "main", "body": "Implements #42"}}

// List open PRs, then the next page
{"tool": "manage_prs", "arguments": {"action": "list", "state": "open", "limit": 20}}
{"tool": "manage_prs", "arguments": {"action": "list", "state": "open", "limit": 20, "cursor": "<pageInfo.nextCursor>"}}

// Preview a merge, then merge the reviewed head
{"tool": "manage_prs", "arguments": {"action": "merge", "pullNumber": 99, "mergeMethod": "squash", "dryRun": true}}
{"tool": "manage_prs", "arguments": {"action": "merge", "pullNumber": 99, "mergeMethod": "squash", "sha": "<headSha>"}}
```

---

## manage_milestones

Manage milestones: CRUD, metrics and deadline tracking. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict, so an unknown parameter is rejected with the list of valid ones. Lists take `limit`, `cursor` and `view` (`summary` default | `detail`) and return a `ListResult` `{items, total?, pageInfo {hasMore, nextCursor?}, truncated, view}`; pass `pageInfo.nextCursor` back as `cursor` for the next page (a cursor is opaque and only valid for the action that produced it). Mutations return an `ActionOutcome` `{ok, code?, state?, data, failures?, nextActions}`; `get` actions return the entity itself and a missing entity is an error.

**Action enum:** `list` | `get_metrics` | `get_overdue` | `get_upcoming` | `create` | `update` | `delete`

Every action takes optional `owner` and `repo` (default: the configured repository; outside `GITHUB_REPO_ALLOWLIST` is refused with `REPO_NOT_ALLOWED`).

### Per-Action Parameters

| Action | Effect | Parameters | Result |
|--------|--------|------------|--------|
| `list` | read | `status`, `sort`, `direction`, `owner`, `repo`, `limit`, `cursor`, `view` | List the repository's milestones, one page at a time, filtered and ordered by GitHub (id, number, title, status `open` or `closed`, due date) |
| `get_metrics` | read | `milestoneId` (req), `includeIssues`, `owner`, `repo` | Get one milestone's progress: open/closed issue counts, completion percentage, overdue and at-risk flags |
| `get_overdue` | read | `includeEmpty`, `limit`, `owner`, `repo`, `view` | List open milestones past their due date, oldest first, with progress metrics; more than `limit` is truncated:true with the full count in total; empty milestones (no issues) are counted once in emptyPastDue, not listed |
| `get_upcoming` | read | `daysAhead`, `limit`, `owner`, `repo`, `view` | List open milestones due within the next N days, soonest first, with progress metrics; more than `limit` is truncated:true with the full count in total |
| `create` | write | `title` (req), `description`, `dueDate`, `owner`, `repo`, `idempotencyKey` | Create a milestone and return it; a duplicate title is refused by GitHub (422) — list first to check |
| `update` | write | `milestoneId` (req), `title`, `description`, `dueDate`, `state`, `dryRun`, `confirm`, `owner`, `repo` | Change a milestone's title, description, due date or state (open/closed) and return it; no field given is ok:false NOTHING_TO_UPDATE; fields not given are left as they are. Closing a milestone that still has open issues is ok:false MILESTONE_HAS_OPEN_ITEMS (state `{openCount, openIssues, truncated}`; next: the same call with `dryRun: true`, or with `confirm: true`) unless `confirm: true`; `dryRun: true` writes nothing and previews the open issues that closing would leave behind |
| `delete` | destructive | `milestoneId` (req), `dryRun`, `owner`, `repo` | Delete a milestone (its issues stay but lose it); with dryRun:true nothing is deleted and the answer says how many issues would lose it |

### Examples

```json
// Create a milestone
{"tool": "manage_milestones", "arguments": {"action": "create", "title": "v2.0 Release", "dueDate": "2026-09-01"}}

// List open milestones, soonest due first
{"tool": "manage_milestones", "arguments": {"action": "list", "status": "open"}}

// Preview a delete
{"tool": "manage_milestones", "arguments": {"action": "delete", "milestoneId": "MI_kwDO...", "dryRun": true}}
```

---

## manage_sprints

Manage sprints, which are the iterations of a project's iteration field. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict, so an unknown parameter is rejected with the list of valid ones. This tool also carries the iteration actions that used to live in `manage_iterations` (`get_config`, `find_by_date`, `assign_items`, and `list_items`, which replaces `get_items`).

**Action enum:** `create` | `list` | `get_current` | `update` | `add_issues` | `remove_issues` | `get_metrics` | `plan` | `delete` | `list_items` | `get_config` | `find_by_date` | `assign_items`

Every action requires `projectId`: a sprint is an iteration of that project's iteration field, and there is no "newest project" fallback. Issues are named by number as a digit string (`"42"`); anything else is rejected.

**Dates.** `endDate` is the sprint's **last day, inclusive**: a sprint from 2026-12-17 to 2026-12-30 lasts 14 days (GitHub's `duration: 14`) and the next sprint starts on 2026-12-31 with no gap. A one-day sprint ends the day it starts; an `endDate` before `startDate` is refused. A sprint's `endDate` is read back as the last instant of that day (`2026-12-30T23:59:59.999Z`), so it is active through its last day; `find_by_date` accepts any date or time on or between the first and last day.

### Per-Action Parameters

| Action | Effect | Parameters | Result |
|--------|--------|------------|--------|
| `create` | write | `projectId`, `title`, `startDate`, `endDate` (all req), `description` (the sprint goal), `issueIds` (1-200 issue numbers), `owner`, `repo`, `idempotencyKey` | `ActionOutcome` with the sprint; issues that could not be assigned, or a goal that could not be saved, make it `ok:false` `PARTIAL_FAILURE`, one failure per issue / per target `goal` (the sprint exists) |
| `list` | read | `projectId`, `status` (`planned` \| `active` \| `completed` \| `all`, default `all`), `limit` (1-100, default 30), `cursor`, `view` | `ListResult` of sprints (`{id, title, startDate, endDate, status, issueCount}`; `detail` = full sprint, each with its own goal as `description`, read in one scan, and `goalFailure` on every sprint when the goals could not be read) |
| `get_current` | read | `projectId`, `includeIssues` (default `false`), `owner`, `repo` | `ActionOutcome` with the sprint and its goal as `description` (`goalFailure` when the goal could not be read); no running sprint is `ok:false` `NO_ACTIVE_SPRINT` with a `list` next action |
| `update` | write | `projectId`, `sprintId` (req), `title`, `description`, `startDate`, `endDate`, `status` (`planned` \| `active` \| `completed`), `owner`, `repo` | `ActionOutcome` with the sprint; no field given is `ok:false` `NO_CHANGES`; `description: ""` clears the goal; a goal that cannot be saved is `ok:false` `GOAL_NOT_SAVED` (the other fields were saved) with a retry call. Rejects overlapping dates and a `status` that contradicts the dates |
| `add_issues` | write | `projectId`, `sprintId`, `issueIds` (req, 1-200 issue numbers), `capacity`, `owner`, `repo` | `ActionOutcome` `{succeeded}`; partial failure is `ok:false` `PARTIAL_FAILURE` with one failure per issue. A sprint left past its capacity (`capacity`, else the average completed in recent finished sprints; none yet means no judgement) still succeeds, with `state.caveats`, `state.load` and `get_metrics` / `list_items` next actions |
| `remove_issues` | write | `projectId`, `sprintId`, `issueIds` (req, 1-200 issue numbers), `owner`, `repo` | `ActionOutcome` `{succeeded}`; partial failure is `ok:false` `PARTIAL_FAILURE` with one failure per issue |
| `get_metrics` | read | `projectId`, `sprintId` (req), `includeIssues` (default `false`), `owner`, `repo` | Totals, completed, remaining, completion percentage, days remaining; an unknown sprint is ok:false SPRINT_NOT_FOUND (as for `update`, `add_issues`, `remove_issues`, `list_items`, `assign_items`) |
| `plan` | write | `projectId`, `sprint {title, startDate, endDate, goals}` (req), `description`, `issueIds`, `owner`, `repo` | Creates the iteration and assigns the issues (never milestones); result as `create` |
| `delete` | destructive | `projectId`, `sprintId` (req), `dryRun`, `confirm` | `dryRun: true` previews `{assignedItems, openItems}`; otherwise `confirm: true` is required, else `ok:false` `CONFIRMATION_REQUIRED` with both calls as next actions. Irreversible: assigned items lose the sprint; an unknown sprint is ok:false SPRINT_NOT_FOUND (`list` shows the current ones) |
| `list_items` | read | `projectId`, `sprintId` (req), `limit` (1-100, default 50), `cursor`, `view` | `ListResult` of `{issueNumber, state}` (`detail` adds `itemId`, `issueId`) |
| `get_config` | read | `projectId`, `fieldName` | Iteration field: `fieldId`, `duration`, `startDay`, `iterations` (active and upcoming), `completedIterations` (ended; `find_by_date` searches both) |
| `find_by_date` | read | `projectId`, `date` (req), `fieldName` | `ActionOutcome` with the iteration containing the date; none is `ok:false` `NO_ITERATION_FOR_DATE` |
| `assign_items` | write | `projectId`, `sprintId`, `itemIds` (req, 1-200 project item IDs `PVTI_…`), `capacity`, `fieldName` | `ActionOutcome` `{succeeded}`; partial failure is `ok:false` `PARTIAL_FAILURE` with one failure per item; the overcommit caveat is as for `add_issues` |

**Sprint goal.** GitHub iterations have no description, so `description` (for `plan`: `sprint.goals` joined, or `description`) is stored as a project status update dated to the sprint (start and target date = the sprint's dates) and read back by `get_current`, `list` with `view: "detail"` and `update` (an empty `description` means no goal is stored; it is never placeholder text). A newer goal wins. `list`, `get_current`, `update`, `get_metrics`, `delete` and `list_items` accept `owner` / `repo` and keep the repository in their next calls.

Pass `pageInfo.nextCursor` back as `cursor` to get the next page; a cursor is opaque and only valid for the action that produced it.

### Examples

```json
// Create a sprint
{"tool": "manage_sprints", "arguments": {"action": "create", "projectId": "PVT_...", "title": "Sprint 5", "startDate": "2026-08-04", "endDate": "2026-08-18"}}

// List active sprints
{"tool": "manage_sprints", "arguments": {"action": "list", "projectId": "PVT_...", "status": "active"}}

// Plan a sprint from issues 42 and 43
{"tool": "manage_sprints", "arguments": {"action": "plan", "projectId": "PVT_...", "sprint": {"title": "Sprint 5", "startDate": "2026-08-04", "endDate": "2026-08-18", "goals": ["Ship login"]}, "issueIds": ["42", "43"]}}

// Preview, then delete a sprint
{"tool": "manage_sprints", "arguments": {"action": "delete", "projectId": "PVT_...", "sprintId": "abc123", "dryRun": true}}
{"tool": "manage_sprints", "arguments": {"action": "delete", "projectId": "PVT_...", "sprintId": "abc123", "confirm": true}}
```

---

## manage_labels

Manage repository labels. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict, so an unknown parameter is rejected with the list of valid ones.

**Action enum:** `list` | `create`

Every action takes optional `owner` and `repo` (default: the configured repository; outside `GITHUB_REPO_ALLOWLIST` is refused with `REPO_NOT_ALLOWED`).

### Per-Action Parameters

| Action | Effect | Parameters | Result |
|--------|--------|------------|--------|
| `list` | read | `owner`, `repo`, `limit` (1-100, default 100), `cursor`, `view` (`summary` default \| `detail`) | `ListResult`: `items` (`{name, color, description}`; `detail` adds `id`), `pageInfo {hasMore, nextCursor?}`, `truncated`, `view` |
| `create` | write | `name` (req, max 50), `color` (6-digit hex, default `ededed`), `description` (max 100), `owner`, `repo` | `ActionOutcome`: `{ok, data: {id, name, color, description}, nextActions}`; a name already in use is ok:false LABEL_EXISTS (use the label as it is, or pick another name) |

Pass `pageInfo.nextCursor` back as `cursor` to get the next page; a cursor is opaque and only valid for the action that produced it.

### Examples

```json
// Create a label
{"tool": "manage_labels", "arguments": {"action": "create", "name": "priority:high", "color": "ff0000", "description": "High priority issues"}}

// List the first 50 labels, then the next page
{"tool": "manage_labels", "arguments": {"action": "list", "limit": 50}}
{"tool": "manage_labels", "arguments": {"action": "list", "limit": 50, "cursor": "<pageInfo.nextCursor>"}}
```

---

## manage_automation

Manage project automations: list, read and delete the automation workflows of a GitHub project. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict.

Workflows are GitHub `ProjectV2Workflow` objects. The Projects API exposes them read-only apart from
deletion - they are authored in the GitHub UI - so there is no create, update, enable or disable action.

**Action enum:** `list_workflows` | `get_workflow` | `delete_workflow`

### Per-Action Parameters

| Action | Effect | Parameters | Result |
|--------|--------|------------|--------|
| `list_workflows` | read | `projectId`, `limit` (1-100, default 50), `cursor`, `view` (`summary` default \| `detail`) | `ListResult` of automations (`summary`: `{id, name, number, enabled}`; `detail` adds `projectId, createdAt, updatedAt`) with `total` on the first page |
| `get_workflow` | read | `workflowId` (req) | `{id, name, number, enabled, projectId, createdAt, updatedAt}` |
| `delete_workflow` | destructive | `workflowId` (req), `dryRun` | `ActionOutcome`: `{deleted, dryRun, workflow}`; `dryRun` deletes nothing and recommends the real call. Irreversible: the API cannot recreate it. `ok:false`: `NOT_FOUND` |

### Examples

```json
// List the workflows of a project
{"tool": "manage_automation", "arguments": {"action": "list_workflows", "projectId": "PVT_kwDOAB..."}}

// Preview, then delete a workflow
{"tool": "manage_automation", "arguments": {"action": "delete_workflow", "workflowId": "PVW_kwDOAB...", "dryRun": true}}
{"tool": "manage_automation", "arguments": {"action": "delete_workflow", "workflowId": "PVW_kwDOAB..."}}
```

---

## manage_events

Subscribe to events and read the event stream: GitHub webhook events, the server's own `mutation.completed` and `pool.*` events and pushed insights. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict. Events are CloudEvents 1.0.

**Action enum:** `subscribe` | `get_recent` | `replay`

### Per-Action Parameters

| Action | Effect | Parameters | Result |
|--------|--------|------------|--------|
| `subscribe` | write | `clientId` (req), `filters[]` (`resourceType`, `eventType`, `kind`, `resourceId`, `source`, `tags`), `transport` (`sse` default \| `internal`), `expiresAt` | `ActionOutcome`: `{ok, data: {subscriptionId, clientId, transport}, nextActions}`. `sse` events are pushed to the connection the same `clientId` opened on `GET /events/stream`; there is no outbound webhook transport (`webhook` and `endpoint` are rejected). A `clientId` holds at most 50 live subscriptions: the 51st is ok:false `SUBSCRIPTION_LIMIT` (reuse the existing subscription or wait for one to expire) |
| `get_recent` | read | `resourceType`, `resourceId`, `eventType`, `kind`, `limit` (1-1000, default 50), `cursor`, `view` | `ListResult` of events, newest first. `summary`: `{id, type, time, subject, resourceType, resourceId, action}`; `detail`: the CloudEvent |
| `replay` | read | `fromTimestamp` (req, ISO-8601), `toTimestamp`, `resourceType`, `resourceId`, `kind`, `limit` (1-1000, default 100), `cursor`, `view` | `ListResult` of the events in the range, newest first: page to the end and reverse to replay in order |

`resourceType` takes the values events carry: `issue`, `pull_request`, `milestone`, `sprint`, `project`, ... (lower case). Issue and pull request events (webhook events and `pool.*`) carry the stable ref `owner/repo#N` as `resourceId` and `subject`; the numeric GitHub id is in `metadata.githubId`. `projects_v2_item` events name the issue the same way and carry `metadata.field`, `from` and `to` for a field change (e.g. `agent_status`). `pool.pr_merged`, `pool.pr_closed`, `pool.pr_reviewed` and `pool.checks_completed` announce GitHub-side PR / CI changes that can move a task. A cursor is opaque and only valid for the action that produced it. The event log is a per-instance file log: run a single writer (see [persistence and events](features/persistence-and-events.md)).

### Examples

```json
// The latest server-side mutations
{"tool": "manage_events", "arguments": {"action": "get_recent", "kind": "mutation.completed", "limit": 20}}

// Subscribe to issue events
{"tool": "manage_events", "arguments": {"action": "subscribe", "clientId": "orchestrator-1", "filters": [{"resourceType": "issue"}]}}

// Replay a day of events, then the next page
{"tool": "manage_events", "arguments": {"action": "replay", "fromTimestamp": "2026-08-01T00:00:00Z", "toTimestamp": "2026-08-02T00:00:00Z"}}
{"tool": "manage_events", "arguments": {"action": "replay", "fromTimestamp": "2026-08-01T00:00:00Z", "toTimestamp": "2026-08-02T00:00:00Z", "cursor": "<pageInfo.nextCursor>"}}
```

---

## manage_status_updates

Create and read project status updates. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict.

**Action enum:** `create` | `list` | `get`

### Per-Action Parameters

| Action | Effect | Parameters | Result |
|--------|--------|------------|--------|
| `create` | write | `projectId`, `body` (req), `status` (`ON_TRACK` \| `AT_RISK` \| `OFF_TRACK` \| `COMPLETE` \| `INACTIVE`), `startDate`, `targetDate` (`YYYY-MM-DD`) | `ActionOutcome` with the update and a `list` next action |
| `list` | read | `projectId`, `limit` (1-100, default 10), `cursor`, `view` | `ListResult`, newest first (`{id, status, createdAt, creator, startDate, targetDate, excerpt}`; `detail` = full body, `bodyHTML`) |
| `get` | read | `statusUpdateId` (req) | `ActionOutcome`; an unknown ID is `ok:false` `STATUS_UPDATE_NOT_FOUND` |

### Examples

```json
// Create a status update
{"tool": "manage_status_updates", "arguments": {"action": "create", "projectId": "PVT_kwDOAB...", "status": "ON_TRACK", "body": "Sprint 5 progressing well, 80% of stories complete"}}

// List status updates, then the next page
{"tool": "manage_status_updates", "arguments": {"action": "list", "projectId": "PVT_kwDOAB...", "limit": 10}}
{"tool": "manage_status_updates", "arguments": {"action": "list", "projectId": "PVT_kwDOAB...", "limit": 10, "cursor": "<pageInfo.nextCursor>"}}
```

---

## ai_generate

AI-powered generation. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict. A **PRD is a GitHub issue** labelled `prd`; its canonical id is the issue number as a digit string (`"42"`), anything else (`"issue-42"`, `42`) is rejected with the expected format. Model-backed results carry `meta` (`degraded`, `degradedReason?`, `model`, `provider`, `usage`, `groundedOn`, `groundingGaps?`); writers preview unless `apply: true`. Without an AI provider every model-backed action answers `ok:false` / `isError` with code `AI_UNAVAILABLE` and `meta.degraded: true`; a failed model call is `AI_CALL_FAILED`; PRD lookups fail with `INVALID_PRD_REFERENCE`, `PRD_NOT_FOUND`, `NOT_A_PRD` or `PRD_TOO_LARGE`.

**Action enum:** `draft_prd` | `get_prd` | `revise_prd` | `generate_tasks` | `add_feature` | `get_next_task` | `analyze_complexity` | `expand_task` | `create_traceability_matrix` | `materialize_tasks`

### Per-Action Parameters

| Action | Effect | Parameters | Result |
|--------|--------|------------|--------|
| `draft_prd` | write | `projectIdea` (req, min 20), `projectName` (req), `author` (req), `targetUsers`, `timeline`, `complexity`, `stakeholders`, `industryContext`, `includeResearch`, `apply`, `agentId` | `ActionOutcome`: `data {mode, prd, markdown, changes, meta, issueNumber?, url?}`. Preview by default (a draft grounded on the real backlog and sprint); `apply: true` stores it as a `prd` issue and returns `issueNumber`. `industryContext` names the domain the PRD is written for; `includeResearch: true` adds market and competitive research (research model role, else the prd role; without either the PRD is drafted without it and says so). `nextActions`: `get_prd`, `generate_tasks` |
| `get_prd` | read | `prd` (req, issue number as digit string) | `ActionOutcome`: `data {issueNumber, url, title, markdown, state, updatedAt, tasks[{issueNumber, title, state, url}], taskSummary}` (the PRD's sub-issues) |
| `revise_prd` | write | `prd` (req), `enhancementType` (default `comprehensive`), `focusAreas`, `apply`, `agentId` | `ActionOutcome`: `data {source, prd, markdown, changes, meta}`; `apply: true` writes the revision back to the PRD issue |
| `generate_tasks` | read | `prd` or `prdContent` (exactly one: a stored PRD's issue number, or PRD text of at least 100 characters), `teamSkills`, `targetComplexity` (1-10: larger work is split, tasks above it are dropped), `maxTasks` (1-50), `includeSubtasks`, `projectId`, `agentId` | Giving neither or both is ok:false INVALID_PRD_SOURCE. Result `{source {issueNumber, url, title, state, updatedAt}, tasks[], meta, nextActions}`; the `tasks` can be passed unchanged to `materialize_tasks`; `nextActions` holds that call (`dryRun: true`), with the placeholder `<PROJECT_NODE_ID>` (its reason says to fill it in) when `projectId` was not given |
| `add_feature` | read | `featureIdea` (req, min 10), `description` (req, min 20), `requestedBy` (req), `targetProject`, `businessJustification`, `targetUsers`, `autoApprove`, `expandToTasks`, `createLifecycle`, `agentId` | Analysis and in-memory task plan with `meta`; nothing is written to GitHub |
| `get_next_task` | read | `projectId`, `featureId`, `assignee`, `teamSkills`, `currentPhase`, `excludeBlocked` (default true), `maxComplexity` (1-10), `limit` (1-20, default 5), `capacity` (hours, not points), `view` (`summary` default \| `detail`) | `ListResult` of ranked recommendations (`total` = eligible candidates, `truncated` when more exist) plus `candidateCount`, `blockedCount`, `source`; deterministic, no AI; with `capacity` the tasks are packed greedily in rank order against their hour estimates, each gets `sprintFit` (tasks with no hour estimate never fit) and the packed total comes back as `capacity {hours, packedHours, remainingHours}` |
| `analyze_complexity` | read | `taskTitle` (req), `taskDescription` (req), `currentEstimate`, `teamExperience`, `projectContext`, `includeBreakdown`, `includeRisks`, `includeRecommendations`, `agentId` | Analysis with `meta` |
| `expand_task` | read | `taskTitle` (req), `taskDescription` (req), `currentComplexity` (req, 1-10), `maxSubtasks`, `maxDepth`, `targetComplexity`, `includeEstimates`, `includeDependencies`, `includeAcceptanceCriteria`, `projectType`, `teamSkills`, `agentId` | Subtasks with `meta` |
| `create_traceability_matrix` | read | `projectId`, `prdContent` (req, min 100), `features` (req), `tasks` (req), `includeUseCases`, `includeTraceabilityLinks`, `includeCoverageAnalysis`, `validateCompleteness` | Matrix, coverage and validation with `meta` (no model involved); a failure is `ok:false` `ACTION_FAILED` |
| `materialize_tasks` | write | `projectId`, `tasks` (req, non-empty `{id, title, description, complexity, estimatedHours, priority, dependencies, acceptanceCriteria, tags}`), `labelPrefix`, `addToProject`, `prd` (stored PRD whose sections go into the bodies), `prdContent`, `dryRun` | `ActionOutcome`: `data` is the materialization (`plan`, `issues`, `milestones`, `sprints`, `skipped`, `dependencies`, `labels`); every failed task, dependency edge or label is in `failures` (`ok:false` `PARTIAL_FAILURE`). With `prd`, every created issue names the PRD ("Part of PRD #N"), becomes its sub-issue, and the idempotency key is scoped to the PRD (the same task title under another PRD is a separate issue). Re-running the same input reuses existing issues, milestones and sprints, so a call that failed part of the plan (`PARTIAL_FAILURE`, or `WRITE_FAILED` when nothing was written) lists that same call again (`dryRun: false`) in `nextActions`: the tasks already created are found by their key and kept, only the missing ones and their blocked-by links are written, and a refusal that is not transient (invalid input, missing permission) needs its cause fixed first. While the `labelPrefix` label cannot be created no issue is written (each task fails as "Not created"), because a re-run finds the tasks by that label; `dryRun` returns the plan and writes nothing |

Removed: `generate_prd` (now `draft_prd`), `enhance_prd` (now `revise_prd`), `parse_prd` (now `generate_tasks` over a stored PRD). `get_next_task` no longer takes `sprintCapacity` / `includeAnalysis`.

### Examples

```json
// Draft a PRD and store it as issue #N
{"tool": "ai_generate", "arguments": {"action": "draft_prd", "projectIdea": "AI-powered task management with real-time collaboration", "projectName": "TaskAI Pro", "author": "pm", "apply": true}}

// Plan its tasks, then create the issues
{"tool": "ai_generate", "arguments": {"action": "generate_tasks", "prd": "42", "maxTasks": 30}}
{"tool": "ai_generate", "arguments": {"action": "materialize_tasks", "projectId": "PVT_...", "labelPrefix": "sprint-1", "dryRun": true, "tasks": [{"id": "t1", "title": "Setup project", "description": "Initialize", "priority": "high", "dependencies": []}]}}

// Rank what to work on next
{"tool": "ai_generate", "arguments": {"action": "get_next_task", "projectId": "PVT_...", "limit": 5}}
```

---

## ai_analyze

AI-powered analysis. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict and per-action required parameters are enforced. Every result carries `meta` (`degraded`, `model`, `provider`, `usage`, `groundedOn`); `degraded: true` means a heuristic stood in for the model. Writers (`enrich_issue`, `enrich_bulk`, `triage_issue`, `triage_all`) preview unless `apply: true` and answer with an `ActionOutcome`: `data` holds `changes {mode, proposed, applied, failures}` and every failed target is in `failures` (`ok:false`, code `PARTIAL_FAILURE` or `WRITE_FAILED`). Without an AI provider the model-backed writers answer `ok:false` / `isError` `AI_UNAVAILABLE` before reading anything from GitHub.

**Action enum:** `enrich_issue` | `enrich_issue_sections` | `enrich_bulk` | `triage_issue` | `triage_all` | `suggest_labels` | `detect_duplicates` | `find_related`

### Per-Action Parameters

| Action | Effect | Parameters | Description |
|--------|--------|------------|-------------|
| `enrich_issue` | write | `projectId`, `issueId` (req, number or node id), `issueTitle`, `issueDescription`, `projectContext`, `owner`, `repo`, `apply`, `agentId` | Propose (or write) labels and a priority for one issue; `nextActions` offers the `apply: true` call |
| `enrich_issue_sections` | read | `issueTitle` (req), `issueDescription`, `projectContext`, `repositoryLabels` (names), `agentId` | Structured sections (Problem / Solution / Context / Impact / AcceptanceCriteria) with per-section confidence; a template stands in without an AI key (`meta.degraded`) |
| `enrich_bulk` | write | `projectId`, `issueIds` (req, 1-25 project item ids), `projectContext`, `owner`, `repo`, `apply`, `agentId` | Enrich several items; each failed item is in `failures` |
| `triage_issue` | write | `projectId`, `issueId` (req), `issueNumber` (req), `issueTitle` (req), `issueDescription`, `projectContext`, `owner`, `repo`, `apply`, `agentId` | Classify one issue; `apply: true` writes the update and audit comment |
| `triage_all` | write | `projectId`, `onlyUntriaged`, `projectContext`, `owner`, `repo`, `apply`, `agentId` | Triage up to 25 open issues per call (`data.remaining` counts the rest) |
| `suggest_labels` | read | `issueTitle` (req), `issueDescription`, `existingLabels` (non-empty; default the repository's label list), `issueHistory`, `config`, `owner`, `repo`, `agentId` | Labels in confidence tiers; a keyword match stands in without an AI key |
| `detect_duplicates` | read | `issueTitle` (req), `issueDescription`, `existingIssues` (default the repository's 100 most recent issues), `thresholds`, `maxResults`, `owner`, `repo`, `agentId` | Duplicate candidates in confidence tiers |
| `find_related` | read | `issueId` (req), `issueTitle` (req), `issueDescription`, `repositoryIssues` (default the repository's 100 most recent issues), `issueLabels`, `relationConfig`, `owner`, `repo`, `agentId` | Related issues by similarity, dependency and shared labels |

### Examples

```json
// Preview, then apply, the enrichment of an issue
{"tool": "ai_analyze", "arguments": {"action": "enrich_issue", "projectId": "PVT_kwDOAB...", "issueId": "42"}}
{"tool": "ai_analyze", "arguments": {"action": "enrich_issue", "projectId": "PVT_kwDOAB...", "issueId": "42", "apply": true}}

// Rewrite an issue into structured sections with confidence scores
{"tool": "ai_analyze", "arguments": {"action": "enrich_issue_sections", "issueTitle": "Add OAuth login", "issueDescription": "Users need SSO"}}

// Triage the untriaged issues of a project (preview)
{"tool": "ai_analyze", "arguments": {"action": "triage_all", "projectId": "PVT_kwDOAB...", "onlyUntriaged": true}}
```

---

## ai_plan

AI-powered planning. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict and per-action required parameters are enforced. Every result carries `meta` (`degraded`, `model`, `provider`, `usage`, `groundedOn`); `degraded: true` means a heuristic stood in for the model, `model: null` with `degraded: false` means no model was involved (pure computation).

**Action enum:** `calculate_capacity` | `prioritize_backlog` | `assess_risk` | `suggest_composition` | `generate_roadmap` | `plan_project_roadmap` | `generate_visualization`

### Per-Action Parameters

| Action | Effect | Parameters | Description |
|--------|--------|------------|-------------|
| `calculate_capacity` | read | `teamMembers` (req, `{name, id?, availabilityPercent 0-100 (default 100), skills?}`), `velocity` (number or `"auto"`, default `"auto"`), `sprintDurationDays` (default 14), `historicalSprints` (`{sprintId, name?, startDate, endDate, plannedPoints, completedPoints, durationDays?}`) | Sprint capacity in points with buffer and confidence (pure computation). `calibration: {calibrated, factor, samples, caveat?}` says how the repository's estimate-vs-actual history (from `complete_task actualPoints`) scaled the velocity; below 3 completed tasks it is uncalibrated with a caveat |
| `prioritize_backlog` | read | `backlogItems` (req), `sprintCapacity` (req), `businessGoals`, `riskTolerance`, `agentId` | Ranked backlog; priority labels stand in without an AI key |
| `assess_risk` | read | `sprintItems` (req), `capacity` (the result of `calculate_capacity`; without it capacity risks are not evaluated), `dependencies`, `agentId` | Risks with mitigations; an algorithmic assessment stands in without an AI key |
| `suggest_composition` | read | `backlogItems` (req), `velocity` (req), `sprintDurationDays` (default 14), `teamMembers`, `businessGoals`, `riskTolerance`, `agentId` | Items that fit the sprint, with reasoning, utilization and risks; carries the same `calibration` block as `calculate_capacity` |
| `generate_roadmap` | read | `requirements` (req, text or items), `constraints`, `businessContext`, `agentId` | Phased roadmap from requirements; nothing is written |
| `plan_project_roadmap` | write | `projectId`, `projectTitle`, `projectDescription`, `sprintDurationWeeks`, `targetMilestones`, `apply`, `agentId` | `ActionOutcome`: plans milestones from the project's issues; `apply: true` creates them and assigns the issues, every failed target is in `failures`. Needs an AI provider (`AI_UNAVAILABLE` otherwise) |
| `generate_visualization` | read | `roadmap` (req, the result of `generate_roadmap`) | Gantt-ready phases, milestones and dependency edges (pure computation) |

Removed: `generate_roadmap` with `projectId` (now `plan_project_roadmap`).

### Examples

```json
// Calculate sprint capacity
{"tool": "ai_plan", "arguments": {"action": "calculate_capacity", "velocity": 20, "sprintDurationDays": 14, "teamMembers": [{"name": "ada", "availabilityPercent": 80, "skills": ["typescript"]}]}}

// Prioritize backlog
{"tool": "ai_plan", "arguments": {"action": "prioritize_backlog", "backlogItems": [{"id": "1", "title": "Fix login", "points": 3}], "sprintCapacity": 20, "businessGoals": ["ship v1"]}}

// Plan a roadmap for an existing project, then create its milestones
{"tool": "ai_plan", "arguments": {"action": "plan_project_roadmap", "projectId": "PVT_kwDOAB..."}}
{"tool": "ai_plan", "arguments": {"action": "plan_project_roadmap", "projectId": "PVT_kwDOAB...", "apply": true}}
```

---

## agent_work

Agent task lifecycle: register, see your own state, check out tasks, report progress, submit and review work. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict, so an unknown parameter is rejected with the list of valid ones.

**Action enum:** `register` | `get_my_state` | `checkout_task` | `release_task` | `complete_task` | `heartbeat` | `check_work_status` | `get_task_context` | `submit_work_product` | `submit_for_review` | `withdraw_submission` | `approve_task` | `reject_task` | `validate_work_product` | `get_handoff_context`

**`taskId`** is the GitHub issue number as a digit string (`"42"`). `"issue-42"`, `"#42"` and `"042"` are rejected with an error naming the expected format.

**Remote identity:** a remote `/mcp` caller may act only as an agent its principal registered (`ownerPrincipal` on the agent record); principals listed in `REMOTE_ORCHESTRATOR_PRINCIPALS` may act as any agent. Anything else is `PolicyDenied` (`policy: "agent-ownership"`). Audit rows carry the `principal` and the agent id (`actor`). stdio is unchanged; see [CONFIGURATION](CONFIGURATION.md).

**Work-loop policy:** `workLoop.requireReview` and `workLoop.requireLinkedPr` (both default true) live in the team policy (`system policy` / `update_policy`). With both off, `complete_task` closes directly and no PR is needed.

**Result:** every action returns an `ActionOutcome` `{ok, code?, data, nextActions}`. A business refusal (no task available, not the owner, budget exhausted, lost claim, self-review, ...) is `ok: false` with a stable `code` and the explanation in `data.message`; the dispatcher marks it `isError`. `nextActions` are ready-to-send calls (`{tool, args, effect, reason}`) for the obvious next step.

### Per-Action Parameters

| Action | Effect | Parameters | Result `data` and `nextActions` |
|--------|--------|------------|---------------------------------|
| `register` | write | `name` (req), `role`, `runtime`, `capabilities`, `budgetTokens`, `metadata`, `parentAgentId` | The agent record. An identity (name, runtime, owner login) that already has a record is **resumed**: the same record comes back with its budget, claims and task, `state.resumed` is `true`, and the next call is `get_my_state`. A second live process using the identity while its owner is heard from (board heartbeat, within the role's stale limit) is refused `AGENT_KEY_IN_USE` (next: `get_my_state` by `name`). Other refusals: `PARENT_NOT_FOUND`, `HIERARCHY_TOO_DEEP`, `TOO_MANY_SUBAGENTS`, `PRINCIPAL_AGENT_LIMIT` (a remote principal already owns `PRINCIPAL_MAX_AGENTS` live agents; resume one by name or deregister one). A new root agent always gets an explicit budget: `budgetTokens`, capped at `AGENT_REGISTER_BUDGET_CAP_TOKENS` for a remote caller that is not an orchestrator, else the standard default; `budgetTokens` never changes the budget of an identity that already has a record. Next: `checkout_task` |
| `get_my_state` | read | exactly one of `agentId` or `name` (with optional `runtime`; resolves the caller's own agent when its id was lost), `staleAfterMinutes` (default 30) | `{agent, task \| null (taskId, issueNumber, title, url, issueState, progress, branch), budget \| null, heartbeat {lastHeartbeat, source, ageMinutes, isStale}, reworkFeedback?, review? {submittedAt?, waitingMinutes?, slaMinutes, overSla, silentMinutes?, submitterSilent?}, caveats}`. Next: claim when idle; heartbeat / submit / release when working; release when the budget is exhausted; check the verdict when in review (`withdraw_submission` too once the wait is over the SLA). `AGENT_NOT_FOUND` for an unknown agent, `AGENT_REF_INVALID` when both or neither of `agentId` and `name` are given |
| `checkout_task` | write | `agentId` (req), `strategy` (`highest_priority` default, `oldest_first`, `skills_match`, `milestone_deadline`, `ai`), `labels`, `milestone`, `projectId` (the pool is this project's open items; omitted: the server's `PROJECT_ID`, else `PROJECT_REQUIRED`; epics/PRDs and issues with open sub-issues are never offered), `view`, `skipBlocked`, `reviewQueue`, `issueNumber` (claim exactly this issue: an assignment, or taking a rejected task back; the pool skips a task held for another agent's rework) | The claimed issue, suggested branch and `reworkFeedback`. Refusals: `NO_TASK_AVAILABLE`, `TASK_ALREADY_HELD`, `BUDGET_EXHAUSTED`, `CLAIM_CONFLICT`, `SUBAGENT_CANNOT_CHECKOUT`, `ISSUE_NOT_IN_PROJECT`, `PROJECT_FIELDS_MISSING`, `VIEW_UNUSABLE`, `DEBITS_UNSETTLED`, `AGENT_NOT_FOUND`. Next: `get_handoff_context` + `heartbeat` for the claimed task; on `NO_TASK_AVAILABLE` (an empty review queue says "No task is awaiting review"): `get_my_state` |
| `release_task` | write | `agentId` (req), `taskId` (req), `reason` | `{message, projectId?, warnings?}`. Refusals: `NOT_TASK_OWNER`, `RELEASE_FAILED`, `AGENT_NOT_FOUND`, `CLAIM_HELD` (the task is submitted for review; next: `withdraw_submission`). Next: `checkout_task` |
| `complete_task` | write | `agentId` (req), `taskId` (req), `summary` (req), `closeIssue` (default true), `prNumber`, `autoCheckoutNext` (default true), `actualPoints` (what the task actually took, in the unit of the project's `Estimate` field; recorded against that estimate to calibrate planning — a task without an `Estimate` records nothing and says so in `warnings`) | `{message, projectId?, nextTask?, nextTaskUnavailable?, warnings?}`. Refusals: `REVIEW_REQUIRED` (policy `workLoop.requireReview`, default true: `submit_for_review`, then a different agent's `approve_task` closes it; next: `submit_for_review`), `NOT_TASK_OWNER`, `CLOSE_FAILED`, `CLAIM_CLEAR_FAILED` (the agent still holds the task; retry). Next: start the auto-claimed task, else `checkout_task` |
| `heartbeat` | write | `agentId` (req), `status` (req: `working` \| `blocked`), `taskId`, `progress`, `progressSummary`, `currentBranch`, `estimatedCompletionMinutes`, `blockerDescription` | `{message}`. `blocked` is written to the board (`agent_status=blocked`; A2A shows `input_required`) and the next `working` beat restores `in_progress`; hand work over with `submit_for_review` (`INVALID_HEARTBEAT_STATUS` otherwise). Written to the claimed project item (`agent_heartbeat_at`, `agent_progress`, `agent_work_branch`), not committed to the registry; a project missing an `agent_*` field is provisioned additively on first use. Refusals: `CLAIM_LOST`, `NOT_HOLDING_TASK`, `PROJECT_FIELDS_MISSING`, `AGENT_NOT_FOUND`. Next: `submit_for_review` / `release_task` |
| `check_work_status` | read | `taskId` (req), `prNumber` | `{taskId, prNumber, prState, reviewStatus, reviewComments, actionRequired}`. Next: `get_handoff_context` when changes were requested; `submit_work_product` for the task's holder when no PR is recorded |
| `get_task_context` | read | `taskId` (req), `agentId` (the agent whose budget pays for the AI suggestions) | Enriched task context (issue, parent, milestone, related issues, acceptance criteria, suggested branch). Next: `get_handoff_context` |
| `submit_work_product` | write | `agentId` (req), `taskId` (req), `branch`, `prNumber`, `noPrReason`, `commitShas`, `filesChanged`, `testsPassed`, `testsFailed`, `testsTotal`, `summary` (req) | The recorded work product. Only the agent holding the task (or one of its subagents) may submit: `NOT_TASK_OWNER`, `AGENT_NOT_FOUND`, `INVALID_TASK_ID`. Under `workLoop.requireLinkedPr` (default true) a PR that exists and closes the issue is required (`PR_REQUIRED`, `PR_NOT_FOUND`, `PR_NOT_LINKED`); a PR closed without merging is no evidence (`PR_CLOSED`); `noPrReason` is accepted only when the policy turns `requireLinkedPr` off. It does not move the board status (`submit_for_review` does); a board-field write failure comes back as `state.warnings`. Next: `submit_for_review` |
| `submit_for_review` | write | `agentId` (req), `taskId` (req), `summary` | `{message}`. When `workLoop.requireLinkedPr` (default true) the agent's newest work product must name a PR that exists and closes the issue (`closingIssuesReferences` or a closing keyword in the PR description). Refusals: `PR_REQUIRED`, `PR_NOT_FOUND`, `PR_NOT_LINKED`, `PR_CLOSED` (the PR was closed without merging: reopen it or open another, record it with `submit_work_product`; next: `submit_work_product` for that task), `NOT_TASK_OWNER`, `AGENT_NOT_FOUND`. Next: `check_work_status`, `get_my_state` |
| `withdraw_submission` | write | `taskId` (req), `agentId` (req) | `{message}`: takes a task out of the review queue back to its holder (the agent is `working` again and keeps the claim, the board status returns to In Progress). A submission that can never be reviewed (the issue is closed, or on no board) is ended instead: the agent is free, `warnings` says nothing was restored on the board, and the next call is `checkout_task`. Refusals: `NOT_TASK_OWNER`, `NOT_IN_REVIEW` (a verdict came first), `CLAIM_HELD` (a reviewer took it), `ISSUE_NOT_IN_PROJECT`, `PROJECT_FIELDS_MISSING`, `AGENT_NOT_FOUND`. Next: `get_handoff_context`, `heartbeat` |
| `approve_task` | write | `reviewerId` (req), `taskId` (req), `summary` | `{message, projectId?, releasedAgentIds, warnings?}`. Closes the issue; does NOT merge the PR. Refusals: `SELF_REVIEW`, `NOT_A_REVIEWER` (policy `workLoop.reviewerRoleRequired` reserves the verdict for agents with the reviewer role; next: `get_my_state`), `NOT_IN_REVIEW`, `CLOSE_FAILED`, `CLAIM_CLEAR_FAILED`. Next: `checkout_task` from the review queue |
| `reject_task` | write | `reviewerId` (req), `taskId` (req), `feedback` (req) | `{message, projectId?, releasedAgentIds, reservedUntil}`: the rejected task is held 30 min for its author and the pool offers it to nobody else. Refusals: `FEEDBACK_REQUIRED`, `SELF_REVIEW`, `NOT_A_REVIEWER` (as `approve_task`), `NOT_IN_REVIEW`, `FEEDBACK_NOT_RECORDED`, `CLAIM_CLEAR_FAILED`. Next: `checkout_task {agentId: <author>, issueNumber: N}` for the submitter (the feedback returns as `reworkFeedback`) and for the reviewer from the queue |
| `validate_work_product` | read | `taskId` (req) | `{valid, findings, recommendation (approve \| reject \| needs_work), workProduct {id, agentId, files, tests, branch, summary}, acceptanceCriteria}` |
| `get_handoff_context` | read | `taskId` (req) | `{issue, acceptanceCriteria, isSubtask, parentContext, reworkFeedback}`: the parent's prior work product and rejection feedback (newest `## Agent Work Rejected` comment across all pages) and the task's own rework feedback |

### Examples

```json
// Register an agent
{"tool": "agent_work", "arguments": {"action": "register", "name": "claude-eng-1", "role": "engineer", "runtime": "claude-code", "capabilities": ["typescript", "react"]}}

// Where am I and what next?
{"tool": "agent_work", "arguments": {"action": "get_my_state", "agentId": "agent-abc123"}}

// Check out a task
{"tool": "agent_work", "arguments": {"action": "checkout_task", "agentId": "agent-abc123", "strategy": "highest_priority"}}

// Send a heartbeat
{"tool": "agent_work", "arguments": {"action": "heartbeat", "agentId": "agent-abc123", "status": "working", "taskId": "42", "progress": 60, "progressSummary": "Tests passing, working on edge cases"}}

// Record a work product, then submit it
{"tool": "agent_work", "arguments": {"action": "submit_work_product", "agentId": "agent-abc123", "taskId": "42", "branch": "feat/42-login", "prNumber": 99, "summary": "Added login form"}}

// Validate a work product against acceptance criteria
{"tool": "agent_work", "arguments": {"action": "validate_work_product", "taskId": "42"}}
```

---

## agent_manage

Agent administration: list agents, budgets, activity and work products, attention and fleet budget briefs, redistribute work and drive PM convergence. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)).

**Action enum:** `list` | `deregister` | `get_activity` | `list_work_products` | `get_budget` | `set_budget` | `reclaim_stale` | `release_claim` | `record_usage` | `get_metrics` | `setup_fields` | `assign_task` | `get_swarm_status` | `rebalance_workload` | `decompose_task` | `smart_assign` | `converge_project` | `converge_until_done` | `cleanup_registry` | `attention` | `fleet_budget` | `delegate_to_copilot` | `copilot_status`

**Lists** (`list`, `get_activity`, `list_work_products`) take `limit` (1-100, default 30), `cursor` and `view` (`summary` default \| `detail`) and return a `ListResult` `{items, total?, pageInfo {hasMore, nextCursor?}, truncated, view}`; pass `pageInfo.nextCursor` back as `cursor` with the same `limit`. **Stateful actions** return an `ActionOutcome` `{ok, code?, data, failures?, nextActions}`: an expected refusal is `ok: false` with a stable `code`, and a batch that partly failed is `ok: false` (`RECLAIM_PARTIAL`, `REBALANCE_PARTIAL`, `ASSIGN_PARTIAL`, `DECOMPOSE_PARTIAL`, `CONVERGE_PARTIAL`, `CLEANUP_PARTIAL`) with one `failures[{target, reason}]` entry per failed target and `data` still reporting what was done. Destructive and bulk actions take `dryRun`; `taskId` is the issue number as a digit string.

### Per-Action Parameters

| Action | Effect | Parameters | Result |
|--------|--------|------------|--------|
| `list` | read | `role`, `status`, paging | `ListResult` of agents (`summary`: id, name, role, runtime, status, taskId; `detail`: full record) |
| `deregister` | destructive | `agentId` (req), `dryRun` | `{dryRun, removed[], message}` (cascades to subagents). Refused (`ok: false`) with `AGENT_HOLDS_CLAIM` or `BUDGET_EXHAUSTED` while a root agent in the subtree holds a claim or has an exhausted budget, or `DEBITS_UNSETTLED` while it owes token debits the registry has not accepted; `failures` names the blockers. `AGENT_NOT_FOUND` for an unknown agent |
| `get_activity` | read | `includeOffline`, `staleAfterMinutes` (default 30), paging | `ListResult` of activity rows: current task, `lastHeartbeat` (newer of the claimed item's `agent_heartbeat_at` and the registry beat), `heartbeatSource`, `isStale`, budget, `completedToday` (since 00:00 UTC). Heartbeats are resolved only for the agents on the page |
| `list_work_products` | read | `taskId` (req), paging | `ListResult` of the task's work products, newest first |
| `get_budget` | read | `agentId` (req) | Budget status (a subagent shows its root's) plus `health {state, silentMinutes?, staleLimitMinutes, holdsClaim}`: the same verdict `attention` and `get_swarm_status` give. `AGENT_NOT_FOUND` for an unknown agent |
| `set_budget` | write | `agentId` (req), `totalTokens` (req), `warningFraction`, `hardStop`, `resetPeriod` | New budget status. `warningFraction`, `hardStop` and `resetPeriod` keep their value unless given. A remote caller must be an orchestrator principal (`REMOTE_ORCHESTRATOR_PRINCIPALS`); any other remote caller is refused `PolicyDenied`; the local stdio operator may always set a budget |
| `reclaim_stale` | write | `staleAfterMinutes`, `agentIds`, `namePattern` (case-insensitive substring of the agent name), `dryRun` | `{reclaimed, dryRun, details[{..., staleAfterMinutes}], failures[], orphanClaimsFreed?, deadSubmissionsFreed?}`. `deadSubmissionsFreed` counts submitters freed because their task can never be reviewed (issue on no board, or closed with no item in review); a task still in review is never freed. `staleAfterMinutes` has no default: omitted, each agent is judged against its role's limit in the team policy (`stale.perRole`, else `stale.defaultMinutes`); given, it is a flat limit for every agent. `agentIds` reclaims only those agents (the `agent_stale` insight uses it). A `budget_exhausted` agent keeps that status after a reclaim. A claim whose board claim could not be cleared is a `failures` entry (`RECLAIM_PARTIAL`). Also run automatically by the **auto-reclaim scheduler** (see below). Next (after a preview): the real run |
| `release_claim` | destructive | `taskId` (req), `projectId`, `dryRun` | Frees an ORPHAN claim: a registry claim (`claims.json` on the `agent-registry` branch) and/or a board `agent_claimed_by` whose holder no longer holds the task (deregistered, or a checkout that died between its board write and its agent update). Refuses (`CLAIM_HELD`) a claim a registered agent still holds: that holder uses `agent_work release_task`, or `reclaim_stale` frees it once stale. `dryRun` lists what would be freed. Partial failure is `ok:false` `RELEASE_CLAIM_PARTIAL` with per-target `failures`. The `registry_drift` insight offers it |
| `record_usage` | write | `agentId` (req), `tokensUsed` (req) | New budget status. Next: `release_task` when the budget is now exhausted |
| `get_metrics` | read | `staleAfterMinutes` | Aggregate + per-agent metrics (throughput, cycle time, budget burn, staleness) |
| `setup_fields` | write | `projectId` | `{created[], existing[], optionsAdded[]}`: idempotently provisions the agent orchestration fields (`agent_claimed_by`, `agent_claimed_at`, `agent_started_at`, `agent_status`, `agent_work_branch`, `agent_pr_number`, `agent_heartbeat_at`, `agent_progress`) |
| `assign_task` | write | `agentId` (req), `projectId`, `taskId` (req), `skipBlocked` (default true) | The claim, or the refusal code (`TASK_BLOCKED` for an open blocker, `TASK_NOT_CLAIMABLE` for a task not free on the board, `TASK_ALREADY_HELD`, `BUDGET_EXHAUSTED`, `ISSUE_NOT_IN_PROJECT`, ...). `skipBlocked: false` assigns a blocked task anyway. A PM claim that bypasses self-service checkout |
| `get_swarm_status` | read | `staleAfterMinutes` (a flat limit; omitted, each agent's role limit in the team policy), `limit` (1-100, default 10), `cursor`, `view` | `{totalAgents, exhausted, stale, blocked, working, idle, offline, agents: ListResult}`: every agent is in exactly one state (the counts sum to `totalAgents`), rows most urgent first (exhausted, stale holding a claim, stale, blocked, working, idle, offline) each with `health`. `nextActions` are the bulk `reclaim_stale` / `cleanup_registry` previews for the stale agents |
| `rebalance_workload` | write | `projectId`, `staleAfterMinutes` (optional, role-aware), `agentIds`, `roleFilter`, `maxAssignments`, `dryRun` | Reclaim stale work, then redistribute project tasks to eligible idle agents. Result keeps `reclaimed`, `reclaimedTasks`, `assigned`, `assignments`, `skippedAgents`, `stageErrors`; a failed stage or checkout is a `failures` entry |
| `decompose_task` | write | `projectId`, `taskId` (req), `subtasks` (req: array of {title, description, acceptanceCriteria?}), `dryRun` | `{parentIssue, created[{number, title, linkedAsSubIssue, addedToProject}], failures[]}`: a subtask that could not be created, linked, added to the project, or the parent comment, is a `failures` entry; the other subtasks are still created |
| `smart_assign` | write | `projectId`, `agentIds`, `roleFilter`, `maxAssignments`, `staleAfterMinutes` (optional, role-aware), `dryRun` | Capability-matched, budget-aware assignment over the whole board. Claimed issues are never offered; blocked and not-free tasks come back in `skippedIssues[{issueNumber, issueTitle, reason: blocked \| not_claimable, detail}]`; stale, busy or exhausted agents are in `skippedAgents[{agentId, agentName, reason, detail}]`. A failed checkout is a `failures` entry |
| `converge_project` | write | `projectId`, `reviewerId`, `dryRun` | Auto-approve passing and auto-reject failing work through normal lifecycle cleanup (with `reviewerId`) or equivalent claim cleanup. Report: `approved`, `rejected`, `decomposed`, `unchanged` (first 20) with `unchangedCount`; every failed step is a `failures` entry (`CONVERGE_PARTIAL`) |
| `converge_until_done` | read | `projectId`, `iteration`, `maxIterations` | One iteration's plan: `progress {total, closed, open, withWorkProduct, passing, failing, unclaimed, inProgress, unknown}`, `errors[]` for unreadable work products. Next: `smart_assign` (preview) for unclaimed work, `converge_project` (preview), the next iteration |
| `cleanup_registry` | destructive | `staleAfterMinutes` (default 30), `dryRun` | `{dryRun, cleaned, wouldRemove, remaining, removed[], skipped[], failed[], summary}`. Agents holding a task or with an exhausted budget are never removed; removal cascades like `deregister`; a record that could not be removed is a `failures` entry (`CLEANUP_PARTIAL`) |
| `attention` | read | `projectId`, `limit` (1-50, default 3), `cursor`, `view` (`summary` default \| `detail`) | Brief of the agents that need attention now, by the one agent-health rule: `swarm.fleet` (counts by state), `swarm.groups[{reason, count, summary, examples[], next[]}]` (one per reason: `budget_exhausted`, `stale`, `blocked`, `budget_warning`, `idle_with_work_available`, each with one bulk call), `swarm.attention` (`ListResult` of one row per agent, most urgent first; `detail` rows add `detail` and their own `next[]`), the review queue (`swarm.reviewQueue.items[{taskId, number, title, url, waitingMinutes, submittedBy?, next[]}]`) and unclaimed ready work, with `snapshot` completeness, `caveats` and `nextActions` |
| `fleet_budget` | read | `projectId` | Brief of token burn per budget owner (root ancestor), most urgent first, with `caveats` and `nextActions` |
| `delegate_to_copilot` | write | `taskId` (req), `projectId`, `baseRef`, `customInstructions`, `dryRun` | Claims the issue for the synthetic agent `copilot-<taskId>` and assigns it to the GitHub Copilot coding agent. Refused while `COPILOT_AGENT_ENABLED` is off (`COPILOT_DISABLED`), when Copilot is not assignable in the repository (`COPILOT_UNAVAILABLE`, nothing is claimed or assigned), or when the claim is refused (its code, e.g. `CLAIM_CONFLICT`); a failed assignment releases the claim (`ASSIGN_FAILED`). On an issue already delegated it syncs instead: records Copilot's PR as a work product and moves the task (ready PR → review queue, merged → completed, closed unmerged → back to the pool); a failed step is a `failures` entry (`COPILOT_SYNC_PARTIAL`). See [Copilot worker](features/copilot-worker.md) |
| `copilot_status` | read | `taskId` (req) | `{phase (not_delegated\|assigned\|working\|ready_for_review\|merged\|closed), claimed, assignedToCopilot, pullRequest?, pendingTransition?}`. Changes nothing; `pendingTransition` is what `delegate_to_copilot` would apply. `COPILOT_DISABLED` while the flag is off |

> **Auto-reclaim scheduler:** the server runs a background sweep every
> `AGENT_RECLAIM_INTERVAL_MS` (default 5 min, enabled by default) that reclaims
> tasks from agents whose heartbeat is older than their role's limit in the team
> policy (`system update_policy`: `stale.defaultMinutes` / `stale.perRole`, default 30) and marks those agents `offline`. Each reclamation is recorded as
> an audit comment on the issue. Disable with `AGENT_RECLAIM_ENABLED=false` or
> `AGENT_RECLAIM_INTERVAL_MS=0`. This is what makes the swarm self-healing — a
> crashed harness no longer blocks a task forever.

### Examples

```json
// List agents, first page
{"tool": "agent_manage", "arguments": {"action": "list", "limit": 20}}

// Who needs a human or orchestrator right now?
{"tool": "agent_manage", "arguments": {"action": "attention", "projectId": "PVT_kwDOAB..."}}

// Token burn per budget owner
{"tool": "agent_manage", "arguments": {"action": "fleet_budget", "projectId": "PVT_kwDOAB..."}}


// Set agent budget
{"tool": "agent_manage", "arguments": {"action": "set_budget", "agentId": "agent-abc123", "totalTokens": 500000, "warningFraction": 0.8, "hardStop": true, "resetPeriod": "daily"}}
```

```json
// PM assigns issue #42 to an agent
{"tool": "agent_manage", "arguments": {"action": "assign_task", "agentId": "agent-abc123", "projectId": "PVT_...", "taskId": "42"}}

// Check swarm status
{"tool": "agent_manage", "arguments": {"action": "get_swarm_status"}}
```

```json
// Capability-matched, budget-aware assignment (preview only)
{"tool": "agent_manage", "arguments": {"action": "smart_assign", "projectId": "PVT_kwDOAB...", "roleFilter": "engineer", "maxAssignments": 5, "dryRun": true}}

// Converge a project: auto-approve, auto-reject, auto-decompose (preview only)
{"tool": "agent_manage", "arguments": {"action": "converge_project", "projectId": "PVT_kwDOAB...", "dryRun": true}}

// Remove stale agents (preview only)
{"tool": "agent_manage", "arguments": {"action": "cleanup_registry", "staleAfterMinutes": 30, "dryRun": true}}
```

---

## discover_tools

Meta-tool for runtime tool discovery. With no arguments it returns a small overview (about 7 KB): per domain the tool, a one-line summary and the action names. `domain`, `tool` (a tool name) or `action` (with `domain` or `tool` when several tools share the name) return the detail: each action's effect (`read` / `write` / `destructive`), one-line summary and required and optional parameters (`tool` and `action` also return the action's full output JSON Schema, `output`); `query` searches. Always available regardless of `MCP_TOOL_GROUPS` and of the role preset, and it describes tools outside your preset. The server also sends a short usage brief (`instructions`) at `initialize`.

### Parameters

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| domain | enum | No | One domain: `projects`, `issues`, `pull_requests`, `milestones`, `sprints`, `labels`, `automation`, `events`, `status_updates`, `analytics`, `ai_generation`, `ai_analysis`, `ai_planning`, `agents`, `system`, `insights`, `branches`, `releases`, `workflows` |
| tool | string | No | One tool by name (for example `manage_issues`, `agent_work`) in full |
| action | string | No | One action in full; combine with `domain` or `tool` when several tools share the action name |
| query | string | No | Free-text search across tool descriptions, action names and action summaries |

### Examples

```json
// The overview: every domain, its tool and action names
{"tool": "discover_tools", "arguments": {}}

// One action with its effect and parameters
{"tool": "discover_tools", "arguments": {"tool": "agent_work", "action": "checkout_task"}}

// One domain, with per-action effects and parameters
{"tool": "discover_tools", "arguments": {"domain": "insights"}}

// Which actions mention milestones?
{"tool": "discover_tools", "arguments": {"query": "milestone"}}
```

---

## manage_workflows

Manage GitHub Actions workflows: list, trigger, monitor runs, and download logs. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict. Every action takes optional `owner` and `repo` (default: the configured repository).

**Action enum:** `list_workflows` | `trigger_dispatch` | `get_run` | `list_runs` | `get_run_logs` | `cancel_run`

### Per-Action Parameters

| Action | Effect | Parameters | Result |
|--------|--------|------------|--------|
| `list_workflows` | read | `limit` (1-100, default 30), `cursor`, `view` | `ListResult` of workflows (`summary`: `{id, name, path, state}`; `detail` adds `url`) with `total` on the first page |
| `trigger_dispatch` | write | `workflowId` (req, ID or file name), `ref` (req), `inputs` | `ActionOutcome`: `{workflowId, ref}` (next: `list_runs` on that branch); `ok:false`: `NOT_DISPATCHABLE` (the workflow has no `workflow_dispatch` trigger or rejects the inputs) |
| `get_run` | read | `runId` (req) | `{id, name, status, conclusion, branch, event, runNumber, createdAt, url, workflowId, headSha, attempt, actor, updatedAt}` |
| `list_runs` | read | `workflowId` (omit for the whole repository), `status`, `branch`, `limit` (1-100, default 30), `cursor`, `view` | `ListResult` of runs, newest first (`summary`: `{id, name, status, conclusion, branch, event, runNumber, createdAt, url}`; `detail` adds `workflowId, headSha, attempt, actor, updatedAt`) |
| `get_run_logs` | read | `runId` (req) | `ActionOutcome`: `{url}` of the time-limited log archive; `ok:false`: `LOGS_UNAVAILABLE` (expired or none) |
| `cancel_run` | destructive | `runId` (req), `dryRun` | `ActionOutcome`: `{cancelled, dryRun, wouldCancel, run}`; `dryRun` cancels nothing. `ok:false`: `RUN_NOT_CANCELLABLE` (already completed) |

Pass `pageInfo.nextCursor` back as `cursor` to get the next page. An `ok:false` result carries GitHub's explanation in `state.message`.

### Examples

```json
// List repository workflows
{"tool": "manage_workflows", "arguments": {"action": "list_workflows"}}

// Trigger a workflow dispatch
{"tool": "manage_workflows", "arguments": {"action": "trigger_dispatch", "workflowId": "ci.yml", "ref": "main", "inputs": {"environment": "staging"}}}

// Failed runs on main, then preview cancelling one in progress
{"tool": "manage_workflows", "arguments": {"action": "list_runs", "status": "failure", "branch": "main"}}
{"tool": "manage_workflows", "arguments": {"action": "cancel_run", "runId": 123456789, "dryRun": true}}
```

---

## analytics

Read-only reporting and role briefs over a project. Every action requires `projectId`; none writes to GitHub. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict.

**Action enum:** `sprint_velocity` | `sprint_burndown` | `cycle_time` | `throughput` | `project_summary` | `milestone_health` | `sprint_health` | `release_readiness` | `status_draft` | `sprint_plan_preview` | `exec_summary` | `standup` | `capacity` | `assignment_plan` | `agent_scorecards` | `trends` | `backlog_health` | `prd_funnel` | `critical_path` | `bottlenecks` | `inflight_etas` | `policy_vs_actual`
### Per-Action Parameters

| Action | Parameters | Description |
|--------|------------|-------------|
| `sprint_velocity` | `projectId`, `lastN` (default 6) | Velocity of the most recent iterations |
| `sprint_burndown` | `projectId`, `sprintId` (default: the current iteration) | Burndown of one iteration |
| `cycle_time` | `projectId`, `sinceDays` (default 30) | Cycle time of items completed in the look-back window |
| `throughput` | `projectId`, `sinceDays` (default 30), `bucket` (`day` \| `week` \| `month`, default `week`) | Completed items per bucket |
| `project_summary` | `projectId` | Totals and breakdowns for the project |
| `milestone_health` | `projectId`, `milestone` (number or title; default every open milestone) | Forecast per milestone against its due date, worst first |
| `sprint_health` | `projectId`, `sprintId` (default: the running sprint) | Verdict, projected spill and the calls to recover |
| `release_readiness` | `projectId`, `milestone` (omit: the nearest-due open milestone that holds open work) | Open issues and PRs blocking a release, and the release call when clear |
| `status_draft` | `projectId` | Preview of a status update; nothing is posted. `nextActions[0]` is the `manage_status_updates` `create` call and carries the body once; empty past-due milestones are left out of the verdict and reported as `housekeeping` |
| `sprint_plan_preview` | `projectId`, `capacity`, `sprintId` | What fits the next sprint (carry-over first), exclusions explained; nextActions commit it with `manage_sprints` `add_issues` |
| `exec_summary` | `projectId` | One verdict on the nearest-due release, spend and the decisions waiting on an executive |
| `standup` | `projectId` | What changed since the previous recorded day: shipped, newly blocked, risks, in review, decisions needed |
| `capacity` | `projectId` | Ready work by priority against idle agents by role, gaps and unassignable work |
| `assignment_plan` | `projectId`, `agentIds` (default every idle agent) | Dry-run of who gets which task and what a rebalance moves; nextActions apply it with `agent_manage` |
| `agent_scorecards` | `projectId`, `days` (default 14) | Per-agent closed items, merged PRs, first-pass rate, rework, tokens and cost |
| `trends` | `projectId`, `periodDays` (default 7) | Daily series and deltas from recorded history |
| `backlog_health` | `projectId` | Unprioritized, unestimated, stale and orphaned backlog work |
| `prd_funnel` | `projectId` | Each open PRD's stage from drafted to done with task counts |
| `critical_path` | `projectId` | Longest chain of blocked open work and the slack before the tightest milestone |
| `bottlenecks` | `projectId` | p50 / p85 time in each stage, the worst stage and the rework rate |
| `inflight_etas` | `projectId` | Expected finish of each claimed, in-flight task from how long recently closed work took (claim to close), per task and per agent, with the work already past the slow tail |
| `policy_vs_actual` | `projectId` | The team's limits (WIP per owner, agent silence, review wait, stalled work, claims without a PR, rejection loops, idle PRs) against what is measured now, breached first with the worst offenders |

The brief actions read one bounded project snapshot (shared across calls for 30 seconds). Every brief carries `generatedAt`, `snapshot {takenAt, complete, truncation, graphqlCost}`, `caveats` and `nextActions`; `snapshot.complete: false` means a cap cut a collection and the verdict is a lower bound.

### Examples

```json
{"tool": "analytics", "arguments": {"action": "sprint_velocity", "projectId": "PVT_kwDOAB...", "lastN": 4}}
{"tool": "analytics", "arguments": {"action": "throughput", "projectId": "PVT_kwDOAB...", "sinceDays": 60, "bucket": "week"}}
{"tool": "analytics", "arguments": {"action": "status_draft", "projectId": "PVT_kwDOAB..."}}
```

---

## manage_releases

Manage GitHub releases: create, update, delete, and query releases. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict. Every action takes optional `owner` and `repo` (default: the configured repository). Releases are curated entities (camelCase fields), not raw GitHub payloads.

**Action enum:** `create` | `list` | `get` | `update` | `delete` | `get_latest`

### Per-Action Parameters

| Action | Effect | Parameters | Result |
|--------|--------|------------|--------|
| `create` | write | `tagName` (req), `name`, `body`, `draft`, `prerelease`, `targetCommitish`, `generateReleaseNotes` | `ActionOutcome` with the release (next: `get`); `ok:false`: `VALIDATION_FAILED` (e.g. the tag already has a release) |
| `list` | read | `limit` (1-100, default 30), `cursor`, `view` | `ListResult`, newest first (`summary`: `{id, tagName, name, draft, prerelease, publishedAt, url}`; `detail` adds `body, targetCommitish, createdAt, author, assetCount`) |
| `get` | read | `releaseId` (req) | The release in full |
| `update` | write | `releaseId` (req), `tagName`, `name`, `body`, `draft`, `prerelease`, `targetCommitish` | `ActionOutcome` with the release (next: `get`) |
| `delete` | destructive | `releaseId` (req), `dryRun` | `ActionOutcome`: `{deleted, dryRun, release}`; the git tag is kept; `dryRun` deletes nothing. `ok:false`: `NOT_FOUND` |
| `get_latest` | read | none | `ActionOutcome` with the latest published release; a repository without one is `ok:true`, `state: {hasRelease: false}` |

Pass `pageInfo.nextCursor` back as `cursor` to get the next page. An `ok:false` result carries GitHub's explanation in `state.message`.

### Examples

```json
// Create a release with auto-generated notes
{"tool": "manage_releases", "arguments": {"action": "create", "tagName": "v2.1.0", "name": "v2.1.0", "generateReleaseNotes": true}}

// List releases
{"tool": "manage_releases", "arguments": {"action": "list", "limit": 10}}

// Publish a draft
{"tool": "manage_releases", "arguments": {"action": "update", "releaseId": 123456, "draft": false}}

// Preview a delete
{"tool": "manage_releases", "arguments": {"action": "delete", "releaseId": 123456, "dryRun": true}}
```

---

## manage_branches

Manage branches and branch protection rules. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict. Every action takes optional `owner` and `repo` (default: the configured repository).

**Action enum:** `get_protection` | `update_protection` | `delete_protection` | `list_branches`

### Per-Action Parameters

| Action | Effect | Parameters | Result |
|--------|--------|------------|--------|
| `get_protection` | read | `branch` (req) | `ActionOutcome`: `{protected: true, rules}` with the rules in the shape `update_protection` takes, or `{protected: false}` (next: a `dryRun` update). `ok:false`: `PLAN_REQUIRED` (private repository on a free plan), `NOT_FOUND` (no such branch) |
| `update_protection` | write | `branch` (req), `required_status_checks`, `enforce_admins`, `required_pull_request_reviews`, `restrictions`, `required_linear_history`, `allow_force_pushes`, `allow_deletions`, `block_creations`, `required_conversation_resolution`, `lock_branch`, `allow_fork_syncing`, `dryRun` | `ActionOutcome`: `{applied, dryRun, changes, rules}`. Rules you omit keep their current value (pull request review settings merge field by field); `null` disables a rule. `changes` is `{rule: {before, after}}`; with `dryRun` nothing is sent and the next action replays the call. `ok:false`: `PLAN_REQUIRED`, `NOT_FOUND`, `VALIDATION_FAILED` |
| `delete_protection` | destructive | `branch` (req), `dryRun` | `ActionOutcome`: `{deleted, dryRun, rules}` with the rules that were (or would be) removed. `ok:false`: `NOT_PROTECTED`, `PLAN_REQUIRED`, `NOT_FOUND` |
| `list_branches` | read | `protected`, `limit` (1-100, default 30), `cursor`, `view` | `ListResult` (`summary`: `{name, protected}`; `detail` adds `commitSha`) |

An `ok:false` result carries GitHub's explanation in `state.message`; `PLAN_REQUIRED` is GitHub's "Upgrade to GitHub Pro or make this repository public" answer.

### Examples

```json
// Get branch protection rules
{"tool": "manage_branches", "arguments": {"action": "get_protection", "branch": "main"}}

// Preview, then require 2 approving reviews and admin enforcement
{"tool": "manage_branches", "arguments": {"action": "update_protection", "branch": "main", "enforce_admins": true, "required_pull_request_reviews": {"required_approving_review_count": 2}, "dryRun": true}}
{"tool": "manage_branches", "arguments": {"action": "update_protection", "branch": "main", "enforce_admins": true, "required_pull_request_reviews": {"required_approving_review_count": 2}}}

// List protected branches
{"tool": "manage_branches", "arguments": {"action": "list_branches", "protected": true}}
```

---

## system

Operations on the server itself. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)): inputs are strict.

**Action enum:** `health_check` | `doctor` | `setup_readiness` | `audit_query` | `audit_summary` | `policy` | `update_policy`

| Action | Effect | Parameters | Result |
|--------|--------|------------|--------|
| `health_check` | read | none | GitHub connectivity, AI providers, rate limits |
| `doctor` | read | `projectId` (agent-field check is skipped without it) | Report `{status: ok\|degraded\|broken, checks, findings[]}`; each finding carries severity, area and its fix (a ready tool call, an env variable or a command) |
| `setup_readiness` | read | `projectId` (default the server's `PROJECT_ID`) | `{capabilities: [{capability, status (ready \| degraded \| unavailable), findingIds[], fix?}]}` for `worker_loop`, `review_gate`, `ai_planning`, `events`, `dashboard`, `remote_mcp`: which platform capabilities work now, from the doctor findings and the server configuration |
| `audit_query` | read | `actor`, `tool`, `toolAction`, `outcome` (`success` \| `error`), `since`, `until`, `limit` (1-500, default 50), `cursor`, `view` | `ListResult` of recorded mutations, newest first. `summary`: `{ts, actor, tool, action, target, outcome, durationMs, error?}`; `detail` adds the redacted args, correlation id and result summary. A refused call (`ok: false`) is recorded as `error` with its code. Errors when the audit log is disabled |
| `audit_summary` | read | `since`, `until` (ISO-8601), `limit` (most records read, newest first; default 2000, at most 20000) | `{window, total, byActor[], byTool[], refusals[], errors[]}`: the recorded mutations counted by actor and tool, with the most frequent refusals and errors (`tool.action: code`). Errors when the audit log is disabled |
| `policy` | read | none | `{actions: {readOnly, deny[]}, stale: {insightsAndBriefs, reclaim: {enabled, afterMinutes}}, team: {source, updatedAt, workLoop: {requireReview, requireLinkedPr, reviewerRoleRequired}, insights: {ackTtlHours, …}, insightThresholds: {effective, overridden[]}}, audit}`: what the server refuses (env) and the team policy in force (stored on the registry branch, ADR-021) |
| `update_policy` | write | `stale: {defaultMinutes?, perRole? {role: minutes \| null}}`, `workLoop: {requireReview?, requireLinkedPr?, reviewerRoleRequired?}`, `insights: {ackTtlHours?, thresholds? {key: number \| null}, bands? {critical, high, medium}}` (at least one field) | `ActionOutcome` whose `data` is the same report as `policy`. Only passed fields change; `perRole` merges by role and `null` removes an override; numbers must be > 0. `insights.thresholds` keys (for example `stalledItemDays`, `prdUnplannedDays`, `unownedReadyMaxAgeDays`, `reviewQueueHours`) take a number to override or `null` to restore the default. A patch that changes nothing writes nothing. An invalid patch is ok:false POLICY_INVALID naming the field; nothing is changed |

```json
// Diagnose the setup
{"tool": "system", "arguments": {"action": "doctor", "projectId": "PVT_kwDO..."}}

// Everything that failed in the last day
{"tool": "system", "arguments": {"action": "audit_query", "outcome": "error", "since": "2026-08-01T00:00:00Z"}}
```

---

## insights

What needs attention, ranked for a role. Detectors read one snapshot of the project (items, PRs, milestones, agents) and raise insights; each carries evidence, a severity and score, and ranked ready-to-send `next` tool calls. Insights recommend only: the server never acts on them. Built from per-action specs ([ADR-015](adr/015-per-action-tool-specs.md)).

**Action enum:** `list` | `list_all` | `ack` | `snooze` | `unsnooze`

`projectId` defaults to the server's `PROJECT_ID`; one of the two is required. Roles: `exec`, `pm`, `em`, `orchestrator`, `worker`, `reviewer`. The same digest is readable as the resource `github://attention/{role}`; a worker reads `github://attention/worker/{agentId}`, which holds only the insights naming that agent (the bare `github://attention/worker` is empty with a hint, never the whole fleet); the prompts `pm_standup`, `sprint_planning`, `exec_status`, `fleet_triage`, `review_queue` and `worker_loop` (args `projectId`, `agentId`) walk a role through its ritual. `github://attention/{role}` is subscribable (`resources/subscribe`): the server sends `notifications/resources/updated` when the push scheduler raises, worsens or resolves an insight for the role (or, for workers, the agent).

| Action | Effect | Parameters | Result |
|--------|--------|------------|--------|
| `list` | read | `role` (req), `projectId`, `minSeverity`, `types[]`, `limit` (1-50, default 10), `cursor`, `fresh`, `agentId` (with role `worker`: only insights about this agent) | Digest `{role, generatedAt, items[] (full insights), total?, pageInfo {hasMore, nextCursor?}, suppressed {count, byType}, projectId, snapshot {takenAt, truncated, truncationNotes}, warnings[]}`, one page of the ranking. Three or more near-identical insights of one type are one item with `group {count, refs[]}` and one next call (the row's `id` names its current member set; `ack`/`snooze`/`unsnooze` with it act on each member by its own id and score, a member that appears later is listed on its own, and an id whose member set changed fails `INSIGHT_NOT_FOUND` with a `list` next call); a live slip outranks a dormant milestone. `agent_stale` is one insight for the whole fleet (count, bulk calls), `unowned_ready_work` counts only agents that are idle by the same rule. What ack/snooze or `minSeverity` hid is counted in `suppressed` |
| `list_all` | read | `projectId`, `limit` (1-100, default 30), `cursor`, `view`, `fresh` | `ListResult` of every raised insight for any role, strongest first. `summary`: `{id, type, severity, score, headline, subject, roles, group?, next[]}`; `detail`: the full insight |
| `ack` | write | `insightId` (req), `role` (req), `projectId`, `note`, `ttlHours` (> 0; default the policy's `insights.ackTtlHours`, 168), `agentId` | `ActionOutcome`; hides the insight for that role only until it worsens or `ttlHours` pass (`ack.expiresAt`). `ok:false`: `INSIGHT_NOT_FOUND` (next: `list` for the role), `INSIGHT_NOT_FOR_ROLE` (next: `list` for an addressed role) |
| `snooze` | write | `insightId` (req), `until` (req, future ISO-8601), `role` (req), `projectId`, `note`, `agentId` | `ActionOutcome` (next: `unsnooze`); `ok:false`: `INSIGHT_NOT_FOUND`, `INSIGHT_NOT_FOR_ROLE`, `INVALID_SNOOZE_UNTIL` |
| `unsnooze` | write | `insightId` (req), `role` (omitted = frees every role's snooze), `projectId` | `ActionOutcome`; `{removed}`; succeeds when nothing was snoozed |

`ack` and `snooze` record who acted: `agentId` when given, else the token's login.

```json
// What does the PM need to look at?
{"tool": "insights", "arguments": {"action": "list", "role": "pm"}}

// Only the worst items for an executive
{"tool": "insights", "arguments": {"action": "list", "role": "exec", "minSeverity": "high"}}

// Hide one from the PM view until Monday
{"tool": "insights", "arguments": {"action": "snooze", "insightId": "<item.id>", "role": "pm", "until": "2026-08-10T09:00:00Z", "note": "waiting for the vendor"}}
```

---

## Granular Tools (Internal)

The compound API is the recommended interface for MCP clients:
- **Fewer tools** — <!-- count:tools -->21<!-- /count --> tools covering <!-- count:actions -->210<!-- /count --> actions, instead of one tool per operation
- **Progressive disclosure** — `discover_tools` lets agents explore capabilities at runtime
- **Same underlying operations** — compound tools delegate directly to the same internal executors
- **Configurable exposure** — `MCP_TOOL_GROUPS` (group names: `core`, `ai`, `agents`, `events`, `system`) lets you limit which tool groups are visible

Granular (per-operation) tools remain registered in `ToolRegistry` as internal implementation contracts for the compound executors; they are **not** listed over MCP and a client cannot call them. See `src/infrastructure/tools/`.

---

*Reference for `mcp-github-project-manager` v7.0.0 — MCP SDK v2 (2026-07-28 spec).*
