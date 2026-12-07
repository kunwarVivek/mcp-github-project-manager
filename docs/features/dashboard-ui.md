# Dashboard UI

A read-only web dashboard at `/ui`, one view per role, on the same HTTP listener as the
[dashboard API](dashboard-api.md) and the [AG-UI stream](ag-ui.md).

## Turn it on

```bash
DASHBOARD_ENABLED=true
AGUI_ENABLED=true            # optional: live updates
INSIGHT_PROJECT_ID=PVT_...   # the project the views read
EVENTS_AUTH_TOKEN=...        # or OAUTH_*: inbound auth is required
pnpm run build               # builds the server and the UI (build/ui)
```

Open `http://127.0.0.1:3001/ui/` and paste the token. It is kept in that tab only (`sessionStorage`).
If the UI was not built, `/ui` answers `503` with the build command.

## Views

|Role|Shows|
|---|---|
|Executive|Release readiness and blockers, milestone health, risks that need a decision|
|Product manager|Attention digest, sprint health, status update draft (never posted from here)|
|Engineering manager, Orchestrator|Fleet summary, agents needing a decision, token budgets, agents and claims, attention|
|Reviewer|Review queue depth and age, items that need review|

Every insight shows its evidence and its next actions as copyable `tools/call` JSON. The UI never
executes a call: copy it and send it from your agent. Each region has loading, empty, error and
full states; a failed refresh keeps the last data and says so; a lower-bound read (truncated
snapshot, unreadable registry) is flagged, not shown as healthy.

The page follows `prefers-color-scheme` and `prefers-reduced-motion`, is keyboard operable and has a
skip link. The current view is in the URL hash (`#/pm`).

## Develop

```bash
pnpm run build:ui            # one-off build to build/ui
pnpm run dev:ui:fixture      # real HttpServer on :3901 over fixture data, token: fixture-token
pnpm run dev:ui              # vite dev server proxying /api and /agui to :3001
```

See [ADR-020](../adr/020-dashboard-ui-spa.md).
