# ADR-019: Read-only dashboard JSON API

**Status:** Accepted
**Date:** 2026-12-07
**Deciders:** Vivek

## Context

A dashboard UI needs the same judgements the MCP tools give agents (role attention, briefs, fleet state, events, audit, doctor) over plain HTTP. Re-implementing them would let the UI and the tools disagree.

## Decision

- `GET /api/v1/*` (and the insight writes in the amendment) on the existing HTTP listener behind `DASHBOARD_ENABLED` (off by default; turning it on starts the listener). One `auth: "inbound"` prefix route, so `EVENTS_AUTH_TOKEN` / OAuth 2.1 apply as for `/events/*`. Any other method is 405 (after authentication) except the writes in the amendment; unknown paths are 404.
- The API composes the services the tools already use (`BriefService`, `InsightService`, `AgentQueryService`, sprint and milestone services, `EventStore`, `MutationAuditLog`, `DoctorService`) through the same memoized getters. A dashboard read therefore shares the project-snapshot memo and rate-limit budget with tool calls. No business rule lives in the route or in `DashboardApi`.
- Bodies follow response contract v2 (ADR-013): lists are `ListResult` with an opaque `pageInfo.nextCursor`, taken back as `?cursor=`; `limit` is 1-100 (default 30). Every response is `Cache-Control: no-store`. Errors are `{ "error": message }`: 400 invalid parameter or cursor (and a missing project), 404 unknown agent, 429 GitHub rate limit, 502 other GitHub failures, 503 audit disabled or server misconfigured, 500 anything else with no detail.
- The project comes from `?projectId=` or `PROJECT_ID`; neither -> 400 naming `PROJECT_ID`. Agents, milestones, events and audit are repository-scoped and need no project.
- Wire types are exported from `src/domain/dashboard/api.ts`; the UI imports them type-only. The brief response shapes moved from `services/briefs/types.ts` to `domain/briefs/types.ts` so that file can reference them without importing a service.
- The audit view never returns tool arguments or result summaries, and passes error text through the credential-pattern redactor again.

## Consequences

- The dashboard is read-only except acknowledging and snoozing insights (amendment below); every other mutation stays on the MCP tools.
- `GET /agents/{id}` mirrors `agent_work.get_my_state` but is not scoped to the calling agent: any holder of the inbound credential can read any agent's state.
- Polling the briefs costs one memoized snapshot read per TTL window, not one per request.

## Amendment (7.0.0): insight ack and snooze

A viewer who sees an insight needs to dismiss it without handing a copy-paste to an agent, so `POST /attention/{id}/ack`, `POST /attention/{id}/snooze` and `DELETE /attention/{id}/snooze` are the only dashboard writes. They call the same `InsightService` methods as the `insights` tool, are refused under `MCP_READ_ONLY` / `MCP_DENY_ACTIONS` as `insights.<action>` writes would be, and are audited under the viewer (JWT `sub`, else `shared-token`). Bodies must be `application/json`, so a browser cannot send one cross-origin without a preflight. `GET /meta` reports `authMode` and `actor` so the UI can say whose name a write carries.
