# Dashboard JSON API

JSON under `/api/v1` on the HTTP listener. Enable with `DASHBOARD_ENABLED=true`
(see [CONFIGURATION.md](../CONFIGURATION.md)); decision record: [ADR-019](../adr/019-dashboard-json-api.md).

Authentication is the same bearer credential as `/events/*` (`EVENTS_AUTH_TOKEN` or OAuth 2.1).
Everything is a `GET` except acknowledging and snoozing insights (below). Every response is
`Cache-Control: no-store`.

| Endpoint | Returns |
|---|---|
| `/meta` | owner, repo, default `projectId`, version, roles, enabled features, `authMode` (`token`, `oauth`, `none`) and `actor` (how a write is attributed) |
| `/projects` | the repository's GitHub Projects (`status=active\|closed\|all`); the ids `?projectId=` takes. Projects owned outside `GITHUB_OWNER` and the `GITHUB_REPO_ALLOWLIST` owners are left out; naming one in `?projectId=` answers `403` `PROJECT_NOT_ALLOWED` |
| `/attention?role=` | ranked attention digest for `exec`, `pm`, `em`, `orchestrator`, `worker` or `reviewer`; optional `limit`, `cursor`, `minSeverity`, `types` (comma list), `agentId` |
| `/insights`, `/insights/{id}` | every raised insight, strongest first (`ListResult`); one insight (404 when no longer raised) |
| `/briefs/{name}` | `sprint_health`, `milestone_health`, `release_readiness` (no `milestone`: the nearest-due open one), `status_draft` (with `delta`: what shipped, slipped or became a new or resolved risk since the last posted update, when there is one), `sprint_plan_preview`, `swarm_attention`, `fleet_budget`, `exec_summary`, `standup`, `capacity`, `assignment_plan`, `agent_scorecards`, `trends`, `backlog_health`, `prd_funnel`, `critical_path`, `bottlenecks`, `inflight_etas` (expected finish per in-flight item and agent from claim-to-close p50/p85 of the last 30 days), `policy_vs_actual` (the team's WIP, stale-agent, review-SLA, stalled-work, claim, rejection and stale-PR limits against what is measured now; changed limits marked), `velocity_chart` (committed vs completed per recent sprint), `burndown_chart` (remaining per day vs the ideal line, scope added marked), `cycle_time_chart` (claimed-to-closed durations for the team or one agent); optional `sprintId` (also the burndown), `milestone`, `capacity`, `days` (scorecards, trends, cycle-time window, default 30), `agentIds` (assignment plan, comma list), `agentId` (cycle-time chart), `lastN` (velocity chart, 1 to 24, default 6) |
| `/agents`, `/agents/{id}`, `/agents/{id}/activity` | activity rows (`includeOffline=true` adds offline agents); one agent's own state with its review wait (`review`) and, when a project is known, its `scorecard`; what the agent did lately (heartbeats, deregistration and the tool mutations it ran), newest first. `limit` bounds the events examined per page, so a page can be short or empty while `pageInfo.hasMore` is true: keep following `nextCursor` |
| `/tasks/{n}` | issue `n` as a work item: state, labels, blockers, `statusEnteredAt` (when a project is known), the agent holding it, its latest submissions and `reviews` (rejection verdicts with reviewer and feedback; an approval leaves no record beyond the issue closing) |
| `/sprints`, `/sprints/current` | sprints (`status`); the running sprint or `{ "sprint": null }` |
| `/milestones`, `/milestones/{n}` | milestones (`status=open\|closed\|all`); one milestone's counts and, when a project is known, its delivery forecast and `items`: open items grouped by blocked, unclaimed, in review, idle and in progress (25 per group, counts exact, `truncated`), blocked chains folded by root cause, the newest closed items and `scopeChange` (size now against the earliest recorded day in the last 30; absent without history) |
| `/events` | CloudEvents, newest first (`resourceType`, `resourceId`, `kind`) |
| `/audit`, `/audit/summary` | mutation audit rows without arguments (`actor`, `tool`, `outcome`); counts by actor and tool with the top refusals and errors (`since`, `until`) |
| `/review-queue` | work waiting for a verdict, longest wait first (`limit`, default 30, at most 100): task, submitter, `submittedAt`, `waitMinutes`, `slaMinutes`, `overSla`, `reworkCount` (rejections so far) and, where an open PR links the task, `pr {number, url, mergeable, blockers}` from the shared merge predicate. `total` and `overSla` count the whole queue |
| `/policy` | the effective permission, stale and team policy (work-loop and insights flags included, and `review.slaHours`) and the repositories a call may target: the configured one plus `GITHUB_REPO_ALLOWLIST` |
| `/setup` | which capabilities (worker loop, review gate, AI planning, events, dashboard, remote MCP) work, from the doctor findings |
| `/doctor` | the `system` `doctor` report |

## Writes

The only writes are the insight actions below. They need the same credential as a read (with OAuth
also the write scope `DASHBOARD_WRITE_SCOPE`, default `dashboard:write`: a token without it gets `403`
`INSUFFICIENT_SCOPE` with an RFC 6750 challenge and nothing is written; the shared `EVENTS_AUTH_TOKEN`
keeps write access), obey
`MCP_READ_ONLY` and `MCP_DENY_ACTIONS` exactly like the `insights` tool (`403` with
`"code": "PolicyDenied"`, the attempt is audited), and are recorded in the audit log as tool
`insights` with the viewer as actor: the JWT `sub`, else `shared-token`. Bodies are JSON
(`Content-Type: application/json`, 1 MB at most); anything else answers a typed 4xx.

| Request | Effect |
|---|---|
| `POST /attention/{id}/ack` `{ "role", "ttlHours"? }` | hide the insight for that role until it worsens or the ack expires (default `insights.ackTtlHours`) |
| `POST /attention/{id}/snooze` `{ "role", "until" }` | hide it until a future ISO-8601 instant |
| `DELETE /attention/{id}/snooze?role=` | show it again at once; succeeds when none was set |

Refusals carry a `code` beside `error`: `INSIGHT_NOT_FOUND` (404), `INSIGHT_NOT_FOR_ROLE` and
`INVALID_SNOOZE_UNTIL` (400). A missing or malformed field is 400; a body that is not JSON
content is 415.

Lists take `limit` (1-100, default 30) and `cursor` (the previous page's `pageInfo.nextCursor`).
`projectId` (query) overrides `PROJECT_ID`; with neither set, project-scoped endpoints
answer 400 naming `PROJECT_ID`. Response types: `src/domain/dashboard/api.ts`.
