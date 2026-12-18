# AG-UI dashboard stream

`POST /agui` pushes the dashboard's state to a UI as an [AG-UI](https://docs.ag-ui.com) event
stream (SSE). Enable with `AGUI_ENABLED=true` (see [CONFIGURATION.md](../CONFIGURATION.md));
decision record: [ADR-018](../adr/018-ag-ui-dashboard-stream.md).

Authentication is the same bearer credential as `/events/*` (`EVENTS_AUTH_TOKEN` or OAuth 2.1).
A stream that was opened with an expiring OAuth token ends with `RUN_ERROR` (`code: "auth_expired"`)
when the token expires; reconnect with a fresh one. The server's insights and briefs are read with
the server's own GitHub credential: `role` only shapes the attention digest, it is not an
authorization boundary.

## Request

The body is an AG-UI `RunAgentInput`; `forwardedProps` selects what to watch:

```json
{
  "threadId": "t1", "runId": "r1", "state": {}, "messages": [], "tools": [], "context": [],
  "forwardedProps": { "role": "pm", "projectId": "PVT_kw..." }
}
```

- `role`: `exec`, `pm`, `em`, `orchestrator`, `worker` or `reviewer` (required).
- `projectId`: the GitHub Project (v2 node id). Optional when `PROJECT_ID` is set.
- Invalid body, role or missing project: `400` with `{ "error": ... }`. No or bad credential: `401`. A project owned outside `GITHUB_OWNER` and the `GITHUB_REPO_ALLOWLIST` owners: `403` `PROJECT_NOT_ALLOWED`.

## Stream

| Event | When |
|---|---|
| `RUN_STARTED` | immediately (`threadId` / `runId` echoed) |
| `STATE_SNAPSHOT` | once the first state is computed; `snapshot` is a `DashboardState` |
| `STATE_DELTA` | the state changed; `delta` is an RFC 6902 patch (`add` / `remove` / `replace`) against the previous state |
| `CUSTOM` `name: "domain_event"` | every domain event (webhook, tool mutation, `insight.raised` / `insight.worsened` / `insight.resolved`); `value` is the CloudEvent as on `/events/stream` |
| `: keep-alive` (SSE comment) | every `AGUI_KEEPALIVE_MS` |
| `RUN_FINISHED` | the server is stopping |
| `RUN_ERROR` | the first state could not be computed, or the credential expired; the stream ends |

A client keeps one state object: replace it on `STATE_SNAPSHOT`, patch it on `STATE_DELTA`.
A domain event is always delivered as `CUSTOM` first; the `STATE_DELTA` it causes follows after
the debounce window, and only if something visible changed.

A viewer that cannot keep up (more than `AGUI_MAX_QUEUE` events queued) has its queue dropped
and receives a fresh `STATE_SNAPSHOT` instead; the domain events it missed can be fetched from
`GET /events/replay/{timestamp}`.

## State shape

The TypeScript type is `DashboardState` in `src/domain/dashboard/state.ts` (the dashboard UI
imports it type-only):

```ts
interface DashboardState {
  projectId: string;
  role: InsightRole;
  asOf: string;                       // moves only when the content changes
  attention: { items: Insight[]; suppressed: SuppressedSummary; warnings: string[] } | null;
  fleet: { budget: FleetBudget; swarm: SwarmAttention; registryError?: string } | null; // without asOf
  sprint: SprintHealth | null;        // null = no sprint is running
  errors: { attention?: string; fleet?: string; sprint?: string };
}
```

A section that could not be computed is `null` and named in `errors`; the other sections still
stream. Timestamps that change on every read (`generatedAt`, the parts' `asOf`) are omitted so
that an unchanged state yields no delta.

## Cost and sharing

Viewers of the same role and project share one channel: one state computation, one delta, fanned
out to all of them. All channels share one subscription to the domain-event stream, held only
while someone is connected. Event bursts are coalesced into one recomputation per
`AGUI_DEBOUNCE_MS`; recomputation reuses the short-lived project snapshot, so it is usually
one GitHub read. Set `INSIGHT_PUSH_INTERVAL_MS` and `PROJECT_ID` so the insight scheduler
publishes `insight.raised` / `insight.worsened` / `insight.resolved` and the dashboard updates without GitHub webhooks.

The AG-UI stream turns off the server-wide socket timeout (`HTTP_TIMEOUT_MS`) for its own
connection; liveness is the keep-alive comment.
