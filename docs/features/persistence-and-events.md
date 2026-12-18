# State, Persistence and Real-time Events

GitHub is the data layer. This page says where every piece of state lives, and
how the one local store, the event history, behaves.

## Where state lives

| State | Lives in | Notes |
|-------|----------|-------|
| Issues, PRs, milestones, projects, fields, items, sprints | GitHub (issues, Projects v2) | Every read goes to GitHub |
| Work products | Issue comments (marker comment per submission) | `WorkProductStore` |
| Agent registry, issue claims, budgets, ops policy, insight state, history digests, calibration | Files on the `agent-registry` branch | See below |
| Event history | Local files under `CACHE_DIRECTORY/events` | See [Event store](#event-store) |
| Mutation audit log | Local JSONL at `AUDIT_LOG_PATH` | Per instance, not GitHub state |

There is **no local resource cache and no background sync**. Release 7.0.0
removed the resource cache, the GitHub state-sync service, the file persistence
adapter and their sync and cache-size settings (the removed names are listed in
[CONFIGURATION.md](../CONFIGURATION.md)). The server starts without a sync
phase and holds no copy of GitHub data between calls. The one read optimisation
is `ProjectSnapshotService`: the insight detectors and role briefs of one request
share a single bounded read of the board, PRs, milestones, registry and budgets,
memoized per project for a short TTL (30 s by default). A failed read is never
memoized.

### Files on the `agent-registry` branch

The branch is bootstrapped on first write. Each file is JSON (or JSONL) written
through the Contents API with a sha compare-and-swap: a writer that loses the
race to a concurrent writer retries, and fails with an explicit error after its
attempts run out. Files that must change together (for example the registry and
the claims) are committed atomically.

| File | Holds |
|------|-------|
| `registry.json` | The agent registry (identities, roles, heartbeats) |
| `claims.json` | Issue-level claims: who holds an issue, worker or reviewer claim |
| `agent-budgets.json` | Budget spend of deregistered identities |
| `ops/policy.json` | The operations policy |
| `insights/<projectKey>/state.json` | Acknowledged and snoozed insights, per role, one file per project (a pre-upgrade `insights/state.json` is read once and copied on the first write) |
| `insights/push-baseline.json` | Baseline for the insight push |
| `history/<projectKey>/<YYYY-MM>.jsonl` | Append-only project history: one digest per project per day, one file per month |
| `calibration/estimates.json` | Estimate calibration ledger |

Because this state is on GitHub, several server instances can share it safely.

## Event store

`EventStore` persists the events the server produces (webhook deliveries,
server mutations, insights, `pool.*` announcements) so a client can read or
replay what it missed.

- **Where**: `<CACHE_DIRECTORY>/events` (default `.mcp-cache/events`).
- **Format**: events are appended, one JSON document per line, to one rolling
  file per day (`events-<date>.jsonl`) by a single serialized writer, so
  concurrent stores never lose or interleave an event. Files from the earlier
  layout (`events-<date>-<n>.json`) stay readable.
- **Retention**: events older than `EVENT_RETENTION_DAYS` (default `7`) are
  deleted. Retention runs when the store starts serving and then hourly.
- **In-memory buffer**: the newest `MAX_EVENTS_IN_MEMORY` events (default
  `1000`) are kept in memory for fast reads; older ones are read from disk.
- **Dedupe across restarts**: the ids of every stored event inside the
  retention window are loaded from disk on the first write after a start. Event
  ids derive from the webhook delivery id, so a redelivery after a restart, or
  after the buffer rolled over, is still a duplicate and stores nothing.
- **Queries**: filter by resource type, resource id, event type, kind, source
  and time range; results page newest-first with an opaque cursor (page size up
  to 1000).
- **Replay**: `getEventsFromTimestamp` returns events from a timestamp;
  `getEventsSince(lastEventId)` returns the events strictly newer than an id,
  oldest first, which is how SSE `Last-Event-ID` resumes. An id the store no
  longer holds resumes from nothing rather than guessing a time.

**Single-writer deployment.** The event history (and the mutation audit log)
are per-instance files, not GitHub state: they are the one place this server
keeps data off GitHub on purpose, because events are a high-volume stream. Run
one server process per event directory; two processes appending to the same
day's file would interleave history, and a second instance sees only its own
webhooks. Mount `CACHE_DIRECTORY` on a persistent volume if events must survive
a container restart.

## Webhooks

`POST /webhooks/github` converts GitHub deliveries into standardized resource
events.

**Supported events:**
- `projects_v2`: Project creation, updates, deletion
- `projects_v2_item`: Project item changes; an edit names the issue (`owner/repo#N`) and the field that moved (`metadata.field`, `from`, `to`)
- `milestone`: Milestone lifecycle events
- `issues`, `sub_issues`, `issue_dependencies`: `resourceId` and `subject` are the stable ref `owner/repo#N`; the numeric GitHub id is `metadata.githubId`
- `pull_request`, `pull_request_review`: resource type `pull_request`, same `owner/repo#N` ref; a closed PR carries `metadata.merged`
- `check_run`, `check_suite`: subject is the PR they gate (else the commit)

Every other type (including GitHub's `ping`) is acknowledged with `200 {skipped: true}` and stores nothing.

**Delivery rules:**
- A delivery is remembered (deduplicated by `X-GitHub-Delivery`) only after its events are stored. A failing store answers `500`, so the same delivery id is processed when it is retried; event ids derive from the delivery id, so a redelivery never stores a second copy.
- Malformed JSON is `400`, a bad signature `401`.
- A signed delivery for a repository outside the configured repository plus `GITHUB_REPO_ALLOWLIST` is acknowledged (`200`, `skipped`, `repository_not_allowed`) and dropped: nothing is stored or streamed. Organization-level project events are matched on their owner login.
- After a delivery is stored, merged / closed / reviewed pull requests and finished check runs refresh the live project snapshot and are announced as `pool.pr_merged`, `pool.pr_closed`, `pool.pr_reviewed`, `pool.checks_completed`. A task whose PR merged but whose claim is still held surfaces as the `pr_merged_unsettled` insight, naming the exact `approve_task` (or `submit_for_review`) call. Nothing settles a claim on its own: a reviewer's verdict does.

## Subscriptions

`EventSubscriptionManager` holds client subscriptions: a `clientId`, a list of
filters (resource type, event type, kind, resource id, source, tags; none =
every event) and a transport.

**Transports:**
- `sse` (default): events are pushed to the connection the same `clientId` opened on `GET /events/stream`
- `internal`: in-process delivery only

There is no outbound webhook transport: a consumer that needs push delivery
holds an SSE stream open, or polls `manage_events get_recent` with a cursor.

**Lifetime and limits:**
- `expiresAt` (ISO-8601, any offset) ends a subscription at that time; expired subscriptions are swept every minute.
- A client may hold at most **50** subscriptions. At the cap, its own expired ones are dropped first; if it is still at 50 the subscribe is refused with `SUBSCRIPTION_LIMIT`. Unsubscribe one or let it expire.

## HTTP endpoints

```
POST   /webhooks/github            GitHub webhook endpoint
GET    /events/stream              SSE stream (?clientId=...)
POST   /events/subscribe           Create a subscription
DELETE /events/subscribe/:id       Remove a subscription
GET    /events/replay/:timestamp   Replay events from a timestamp
GET    /events/recent              Recent events
GET    /health                     Status; with valid credentials also event store and subscription statistics
```

All `/events/*` routes require `Authorization: Bearer $EVENTS_AUTH_TOKEN`; with no
token configured they fail closed with HTTP 503 (`EVENTS_ALLOW_UNAUTHENTICATED=true`
disables the check for trusted local development only). `/webhooks/github` is
authenticated by its HMAC signature and `/health` is open. The listener binds
`127.0.0.1` unless `HTTP_HOST` is set, and honors `X-Forwarded-For` only from
`HTTP_TRUSTED_PROXIES`.

## MCP tool: `manage_events`

| Action | Effect | Purpose |
|--------|--------|---------|
| `subscribe` | write | Register a subscription (`clientId`, `filters`, `transport`, `expiresAt`) and return its id |
| `get_recent` | read | Recent events, newest first, paged with `limit` / `cursor` |
| `replay` | read | Events from `fromTimestamp` (optionally to `toTimestamp`), paged |

```json
{
  "name": "manage_events",
  "arguments": {
    "action": "subscribe",
    "clientId": "my-client",
    "filters": [{ "resourceType": "project", "eventType": "created" }],
    "transport": "sse",
    "expiresAt": "2026-12-31T00:00:00Z"
  }
}
```

See [TOOLS.md](../TOOLS.md) for the full parameters.

## Configuration

```bash
CACHE_DIRECTORY=.mcp-cache           # event store lives in <dir>/events
EVENT_RETENTION_DAYS=7               # event retention period
MAX_EVENTS_IN_MEMORY=1000            # in-memory event buffer
WEBHOOK_SECRET=your-webhook-secret   # GitHub webhook HMAC secret
HTTP_PORT=3001                       # HTTP listener
SSE_ENABLED=true                     # enable Server-Sent Events
EVENTS_AUTH_TOKEN=...                # bearer token for /events/*
```

The full list is in [CONFIGURATION.md](../CONFIGURATION.md).

## Troubleshooting

**Webhook signature validation fails:** verify `WEBHOOK_SECRET` matches the secret configured on the GitHub webhook.

**Events not being received:**
```bash
curl http://localhost:3001/health
# Verify the GitHub webhook points at this server's /webhooks/github and
# that firewall and network allow it.
```

**High memory usage:** lower `MAX_EVENTS_IN_MEMORY`; events beyond the buffer are read from disk.

**Disk growth:** lower `EVENT_RETENTION_DAYS`, or delete old `events-*.jsonl` files while the server is stopped.

**Inspect events:**
```bash
ls -la .mcp-cache/events/
curl -H "Authorization: Bearer $EVENTS_AUTH_TOKEN" "http://localhost:3001/events/recent?limit=10"
```
