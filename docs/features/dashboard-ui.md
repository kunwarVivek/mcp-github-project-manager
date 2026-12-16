# Dashboard UI

A read-only web dashboard at `/ui`, one view per role, on the same HTTP listener as the
[dashboard API](dashboard-api.md) and the [AG-UI stream](ag-ui.md).

## Turn it on

```bash
DASHBOARD_ENABLED=true
AGUI_ENABLED=true            # optional: live updates
PROJECT_ID=PVT_...   # the project the views read
EVENTS_AUTH_TOKEN=...        # or OAUTH_*: inbound auth is required
pnpm run build               # builds the server and the UI (build/ui)
```

Open `http://127.0.0.1:3001/ui/` and paste the token. It is kept in that tab only (`sessionStorage`).
If the UI was not built, `/ui` answers `503` with the build command.

## Views

Each role page opens with the answer to that role's question (a verdict and its reasons) and the decisions waiting on that role, then grouped evidence. Forecasts (`agent_stale_soon`, `claim_at_risk`, `review_sla_forecast`, `release_unlikely`, `scope_creep`, `single_point_of_failure`) are listed before what has already happened, each with the call that prevents it and acknowledge/snooze. Trends show "no comparison yet" when too little history is recorded; brief caveats are shown, not hidden.

|Role|First screen answers|Then|
|---|---|---|
|Executive|Will the release land: verdict, up to three reasons, committed vs forecast date, slip, scope and throughput movement|Decisions needed, spend with the projected budget run-out against the due date, trends, velocity chart, milestone health, risks|
|Product manager|What needs deciding today, and what changed since the last standup (newly blocked, new risks, in review, shipped)|Sprint health with goal, a day-by-day burndown against the ideal line (scope added marked), velocity chart, blocked work by cause and open work by state, sprint plan preview (what goes in, capacity fit, what is left out and why, the call to apply it; nothing is applied from here), release gates, backlog health, PRD funnel, status update draft with what changed since the last posted update (never posted from here), attention digest|
|Engineering manager|Is the team healthy: one verdict from agent health, capacity, forecasts and flow|Single points of failure and agents about to go quiet, expected finish per in-flight item and agent (from recent cycle times), team policy against measured reality (WIP, stale, review SLA; breached first, changed limits marked), capacity (ready work vs idle agents), bottlenecks (time in stage), team cycle-time distribution (p50/p85), velocity chart, agent scorecards, trends, token budgets, agents and claims|
|Orchestrator|What needs dispatching: stale agents, claims forecast to fail, ready work waiting|Claims at risk (soonest first), assignment plan and rebalance, stale agents with reclaim calls, critical path, agents and claims, attention|
|Reviewer|Which review to take first: the queue ordered by closeness to the review SLA, with the wait since submission|Reviews about to breach the SLA, rework by submitter, items that need review|
|Platform (`#/ops`)|Setup readiness per capability (broken first, with the fix), policy (read-only, denied actions, work-loop flags, the effective insight thresholds with the team's changes marked), audit summary (refusals and errors first), how you are authenticated, projects||

### Detail pages

Every id in a list links to a page for that record. Each opens with a verdict and its reason, then grouped evidence, then the insights about the record (forecasts first) with their next call and acknowledge/snooze.

|Route|First screen answers|Then|
|---|---|---|
|`#/agents/<id>`|Is this agent healthy, and why|Current claim and review wait against the SLA, token burn and projected exhaustion, scorecard, recent activity|
|`#/tasks/<n>`|Where is this task stuck and who holds it|What it waits on and holds up, pull request and checks, review history|
|`#/milestones/<n>`|Will it land by the due date|Release gates and open items by state, blocked chains by root cause, scope change|
|`#/insights/<id>`|What is wrong and what decision it asks for|Evidence, what it is about, folded insights, next calls, acknowledge or snooze|

Acknowledge and snooze are the only writes the dashboard makes; they are recorded under your identity (`#/ops` shows who the server believes you are) and turn off, with the reason in text, on a read-only server or one that does not identify viewers.

Every insight shows its evidence and its next actions as copyable `tools/call` JSON. The UI never
executes a call: copy it and send it from your agent. Each region has loading, empty, error and
full states; a failed refresh keeps the last data and says so; a lower-bound read (truncated
snapshot, unreadable registry) is flagged, not shown as healthy.

The page follows `prefers-color-scheme` and `prefers-reduced-motion`, is keyboard operable and has a
skip link. The current view is in the URL hash (`#/pm`).

The header's project switcher lists `GET /api/v1/projects`. The selected project is part of the URL
(`#/pm?project=<id>`), so a link carries it; every read passes it as `?projectId=`. The server's
`PROJECT_ID` is the default and leaves the URL clean.

## Develop

```bash
pnpm run build:ui            # one-off build to build/ui
pnpm run dev:ui:fixture      # real HttpServer on :3901 over fixture data, token: fixture-token
pnpm run dev:ui              # vite dev server proxying /api and /agui to :3001
```

See [ADR-020](../adr/020-dashboard-ui-spa.md).
