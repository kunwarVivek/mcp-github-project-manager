# ADR-017: A2A v1 server adapter over the task pool

**Status:** Accepted
**Date:** 2026-12-07
**Deciders:** Vivek

## Context

Agents outside this server's MCP clients (other vendors' orchestrators, remote agent platforms) need to delegate work into the agent task pool and follow it. Agent2Agent (A2A) is the interoperable protocol for that. The pool already exists: GitHub issues that are items of one project, claimed through `agent_*` project fields, reviewed, completed.

`@a2a-js/sdk` 1.3.0 implements A2A **v1.0** (`lf.a2a.v1`, `A2A_PROTOCOL_VERSION = "1.0"`; the v0.3 shapes live in an opt-in compat module we do not enable). It provides types, a transport-agnostic `A2ARequestHandler` interface and `JsonRpcTransportHandler`. It also ships an `AgentExecutor`/`TaskStore` runtime (`DefaultRequestHandler`) and Express middleware, neither of which fits.

## Decision

- **One protocol binding: JSON-RPC over HTTP** (`POST /a2a`, `auth: "inbound"`) plus the public agent card (`GET /.well-known/agent-card.json`). `A2A_ENABLED` (off by default) mounts both and starts the HTTP listener. No REST or gRPC binding.
- **We implement `A2ARequestHandler` ourselves** (`infrastructure/a2a/PoolRequestHandler.ts`) and reuse the SDK's `JsonRpcTransportHandler` for parsing, validation and error codes. `DefaultRequestHandler` is rejected: it keeps its own task store and event bus and expects an in-process executor, but here the task's state of record is GitHub and the work is done by independent agents through the agent tools. A second store would drift. The Express adapter is not used; the HTTP server is `node:http` and the route is a few lines (`routes/a2a.ts`).
- **Task id = the GitHub issue number** as a digit string (the platform's canonical task id). Any other id is rejected with `-32602` naming the expected format. **contextId** is kept in a hidden `<!-- a2a-context: ... -->` marker in the issue body (client-supplied or a generated UUID; `task-<n>` for items not created through A2A).
- **The pool is the project** `A2A_PROJECT_ID`. A task is "pool" only if its issue is an item of that project; anything else is `TaskNotFound`. `SendMessage` creates the issue (label `A2A_TASK_LABEL`) and adds it to the project; if the add fails the issue is closed as not planned and the call fails (never a success for a write that did not land).
- **A2A version header:** a request without `A2A-Version: 1.0` is answered `-32009` (the spec treats a missing header as 0.3, which this server does not serve).

### State mapping (`services/a2a/pool-task-state.ts`, one function, one table test)

| Pool item | A2A state | Status message |
|---|---|---|
| open, never claimed (no/`unclaimed` `agent_status`) | `SUBMITTED` | |
| open, `in_progress` or `agent_claimed_by` set | `WORKING` | |
| open, `review` (submitted, awaiting a reviewer) | `WORKING` | "Submitted; awaiting review." |
| open, `blocked` | `INPUT_REQUIRED` | "The agent working on this task is blocked." |
| open, unclaimed after `reject_task` (newest `## Agent Work Rejected` comment) | `INPUT_REQUIRED` | the reviewer's feedback |
| open, `completed` (completed without closing) | `COMPLETED` | |
| closed (completed) | `COMPLETED` | artifacts: pull requests |
| closed as not planned | `CANCELED` | |
| closed as duplicate | `REJECTED` | |

`FAILED` and `AUTH_REQUIRED` are never produced; a `ListTasks` filter for them returns an empty page. Artifacts of a completed task are one URL part per pull request (from structured work products and `complete_task` comments), plus a data part with branch, files and test results when a work product recorded them.

### Methods

- `SendMessage`: no `taskId` creates a task (first text line = title, all parts = description; `data`/`url` parts are rendered, `raw` parts are `ContentTypeNotSupported`). With a `taskId` the message is recorded as a comment on the task (the answer to `INPUT_REQUIRED`); a finished task answers `UnsupportedOperation`. It **always returns the task immediately** in `SUBMITTED`: the spec's blocking mode would hold the call until independent agents finish, which can take days. Clients follow with `GetTask` or a stream.
- `GetTask`, `ListTasks`: one GraphQL read each. The `ListTasks` page token wraps the GraphQL cursor plus an offset inside that page, so state/context filters never skip or repeat a task. `totalSize` is the project's item count when unfiltered, else the size of the page's matches. `historyLength` is accepted; history is always empty (GitHub holds the conversation).
- `CancelTask`: refused with `TaskNotCancelable` (`-32002`) when the task is claimed, in review, blocked or finished; otherwise closed as not planned. GitHub has no compare-and-swap, so the state is re-read after the close; a claim that landed in between reopens the issue and the cancel is refused.
- `SendStreamingMessage` / `SubscribeToTask`: SSE. First event is the task; then `statusUpdate` events when the task's state or message changes, driven by the in-process domain event bus (`Task*` events about that issue) plus a slow re-read (30 s) so a change made elsewhere (a human closing the issue, another process) still ends the stream. The stream ends at a terminal state (artifact updates first) or when a task newly needs input, when the client leaves, or when the caller's credential expires. Subscribing to a finished task is `UnsupportedOperation`.
- Push notifications, extended agent card: `PushNotificationNotSupported` (`-32003`), `ExtendedAgentCardNotConfigured` (`-32007`).

### Card

Name/description/version, one `JSONRPC` interface at `<A2A_PUBLIC_URL>/a2a` (v1.0), `streaming: true`, `pushNotifications: false`, a single `bearer` HTTP security scheme (our inbound auth: `EVENTS_AUTH_TOKEN` or an OAuth 2.1 access token), skills `create_task` and `track_task`. Served as proto-JSON (`AgentCard.toJSON`), which is what the SDK client and other v1 clients parse.

## Consequences

- Every authenticated caller shares one pool; there is no per-caller task ownership (as with `/events/*` and `/mcp`). Use separate deployments for separate tenants.
- Stream latency for changes made by another process is up to 30 s; in-process agent tool calls are immediate.
- A task's `statusTimestamp` is the issue's `updatedAt`; moving a board field alone does not bump it.
- Adding a state means changing `derivePoolState` and its table test together.
