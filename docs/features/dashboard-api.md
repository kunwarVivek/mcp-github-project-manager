# Dashboard JSON API

Read-only JSON under `/api/v1` on the HTTP listener. Enable with `DASHBOARD_ENABLED=true`
(see [CONFIGURATION.md](../CONFIGURATION.md)); decision record: [ADR-019](../adr/019-dashboard-json-api.md).

Authentication is the same bearer credential as `/events/*` (`EVENTS_AUTH_TOKEN` or OAuth 2.1).
Only `GET` is accepted. Every response is `Cache-Control: no-store`.

| Endpoint | Returns |
|---|---|
| `/meta` | owner, repo, default `projectId`, version, roles, enabled features |
| `/attention?role=` | ranked attention digest for `exec`, `pm`, `em`, `orchestrator`, `worker` or `reviewer` |
| `/insights` | every raised insight, strongest first (`ListResult`) |
| `/briefs/{name}` | `sprint_health`, `milestone_health`, `release_readiness` (needs `milestone`), `status_draft`, `sprint_plan_preview`, `swarm_attention`, `fleet_budget`; optional `sprintId`, `milestone`, `capacity` |
| `/agents`, `/agents/{id}` | activity rows (`includeOffline=true` adds offline agents); one agent's own state |
| `/sprints`, `/sprints/current` | sprints (`status`); the running sprint or `{ "sprint": null }` |
| `/milestones` | milestones (`status=open\|closed\|all`) |
| `/events` | CloudEvents, newest first (`resourceType`, `resourceId`, `kind`) |
| `/audit` | mutation audit rows without arguments (`actor`, `tool`, `outcome`) |
| `/doctor` | the `system` `doctor` report |

Lists take `limit` (1-100, default 30) and `cursor` (the previous page's `pageInfo.nextCursor`).
`projectId` (query) overrides `INSIGHT_PROJECT_ID`; with neither set, project-scoped endpoints
answer 400 naming `INSIGHT_PROJECT_ID`. Response types: `src/domain/dashboard/api.ts`.
