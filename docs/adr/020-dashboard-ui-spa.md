# ADR-020: The dashboard UI is a static React SPA served by the MCP server

**Status:** Accepted
**Date:** 2026-12-07
**Deciders:** Vivek

## Context

Humans (executives, PMs, engineering managers, reviewers) need the attention digest, sprint and
release health, and the agent fleet without going through an assistant. The data is already
served by the read-only JSON API (ADR-019) and the AG-UI stream (ADR-018).

## Decision

- **A static single-page app in `ui/`**, React 19 and Vite, built to `build/ui` and mounted at
  `/ui` with `staticRoute` (SPA fallback, hashed assets cached as immutable). No UI server, no
  server-side rendering, no runtime dependency beyond `react` and `react-dom`.
- **Mounted only when the dashboard API is on** (`DASHBOARD_ENABLED`): the page is useless without
  it. The static files are public (they hold no data); every `/api/v1` and `/agui` call carries the
  bearer token and passes inbound auth. Without a built UI, `/ui` answers 503 with the build
  command rather than a bare 404.
- **Read only.** The UI never executes a tool call. Every insight and brief shows its evidence and
  its `next` actions as copyable MCP `tools/call` JSON; the human sends it from their agent.
- **Wire types are imported with `import type`** from `src/domain/dashboard`, `briefs` and
  `insights`, so a contract change breaks `pnpm run typecheck` (which includes `ui/`).
- **State lives in the URL hash** (`#/pm`), the token in `sessionStorage` (cleared with the tab).
  On 401 the UI asks for a token again.
- **Live data:** REST fills the page at once; the AG-UI stream for the current role then
  overrides attention, fleet and sprint with its state (snapshot, then JSON Patch deltas). Briefs
  the stream does not carry (milestones, release readiness, status draft, agent roster) are
  refetched when the state's `asOf` moves. If the stream is unavailable the page keeps working
  from REST and says "Live updates off".
- **Atomic design folders** (`atoms`, `molecules`, `organisms`, `templates`, `pages`). View-model
  logic is plain TypeScript in `ui/src/lib` and is unit-tested without a DOM.

## Consequences

- `pnpm run build` also runs `vite build`; the Docker builder copies `ui/`.
- `pnpm run dev:ui:fixture` serves the real HttpServer over fixture data for UI work without GitHub.
- A role view is added by adding the role to `ROLE_VIEWS` and a page kind in `pages/RolePage.tsx`.
