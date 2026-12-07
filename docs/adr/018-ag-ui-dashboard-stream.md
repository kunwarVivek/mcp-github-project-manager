# ADR-018: AG-UI for pushing state to the dashboard

**Status:** Accepted
**Date:** 2026-12-07
**Deciders:** Vivek

## Context

The dashboard must show attention, fleet budget and sprint health the moment they change, not on
a refresh. The server already has a push channel (`/events/stream`: CloudEvents over SSE), but a
CloudEvent says *that* something happened; the UI would have to re-fetch and re-merge several
read models and decide on its own when a digest changed. Writing a private state-sync protocol
for one UI would be the third event format on the server.

## Decision

`POST /agui` speaks [AG-UI](https://docs.ag-ui.com), encoded with `@ag-ui/encoder` and validated
with `@ag-ui/core` schemas:

- The server owns the dashboard state (`DashboardState`, one per role and project). The UI gets a
  `STATE_SNAPSHOT` and then RFC 6902 `STATE_DELTA`s: it keeps one object and applies patches,
  with no merge logic. AG-UI state events are exactly this model.
- Domain events keep their CloudEvents shape and ride along as `CUSTOM` `domain_event`, so the
  UI can show a live feed without a second connection.
- State is recomputed on domain events (debounced), not polled by default: the insight scheduler
  and webhooks already publish when something worsens. `AGUI_REFRESH_MS` adds a periodic
  recomputation for installations without either.
- Volatile timestamps are excluded from the state so an unchanged recomputation produces an empty
  patch and nothing is sent.
- One computation and one domain-event subscription are shared by all viewers of a role and
  project, and exist only while someone is connected. A slow viewer is resynchronized with a
  snapshot rather than buffered without bound (AG-UI allows a snapshot at any time).
- The diff is a small in-repo `add`/`remove`/`replace` implementation (`domain/dashboard/json-patch.ts`):
  state is plain JSON and arrays are compared by index, so no patch library is needed.

## Consequences

- Any AG-UI client (CopilotKit and others) can render the stream; the dashboard UI uses the same
  `DashboardState` type.
- Array patches are index-based: reordering an array yields several `replace` ops, not a move.
  Acceptable at top-K sizes.
- The endpoint is `POST` because AG-UI clients send a `RunAgentInput`; it is read-only.
- Insights are computed with the server's GitHub credential regardless of the caller; `role` is a
  view, not an authorization boundary (same as `/api/v1/attention`).
