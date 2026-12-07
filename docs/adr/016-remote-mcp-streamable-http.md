# ADR-016: Remote MCP over stateless Streamable HTTP

**Status:** Accepted
**Date:** 2026-12-07
**Deciders:** Vivek

## Context

The server spoke MCP only over stdio, so one process served one local client. Teams and agent fleets need one shared deployment that many clients reach over the network, with the same tools, policy and audit as a local run. MCP 2026-07-28 made Streamable HTTP stateless: no session id, no standing GET stream, a protocol envelope on every request.

## Decision

- `POST /mcp` on the existing HTTP listener, behind `MCP_HTTP_ENABLED` (off by default; turning it on starts the listener). It is an `auth: "inbound"` route, so `EVENTS_AUTH_TOKEN` and/or OAuth 2.1 apply exactly as for `/events/*`; with neither configured it answers 503 and never reaches the SDK.
- The route uses the SDK's `createMcpHandler(factory)`. The factory is the same `createMcpServer(...)` stdio uses, called once per request, so tools, guard, instructions, prompts, resources, policy and audit cannot drift between transports and no state is shared between clients. Servers built for HTTP are not remembered as `this.server`; sampling and shutdown stay bound to the stdio connection.
- `legacy: "stateless"` (the SDK default) keeps 2025-era clients working: each of their requests is also answered by a fresh server. GET and DELETE are 405 (`Allow: POST`): there is no session to resume or end and no GET stream.
- Origin validation: a request that carries `Origin` is rejected with 403 unless the origin is on `HTTP_ALLOWED_ORIGINS` (the same allowlist as CORS). Clients that are not browsers send no `Origin` and are unaffected.
- Identity: the inbound principal (`ctx.auth.subject`) is stored in an `AsyncLocalStorage` (`mcp/caller-context.ts`) for the duration of the request. `ToolDispatcher` records it as audit actor and `callerIdentity()` (insight ack/snooze attribution) returns it when the call carries no agent id; it overrides the process-wide token login. A credential without a subject (shared bearer) falls back to the token login.
- RFC 9728: set `OAUTH_RESOURCE_URL` to the public `https://<host>/mcp`. The metadata is then served at `/.well-known/oauth-protected-resource/mcp` and every `WWW-Authenticate` challenge points at it.
- `/mcp` lifts the server's webhook-sized socket timeout (5 s default) to 5 minutes: a tool call that touches GitHub or an AI provider sends no bytes until it finishes.

## Consequences

- The per-IP rate limit (`HTTP_RATE_LIMIT`) also counts `/mcp` requests; raise it for busy fleets.
- Stateless means no server-to-client requests: MCP sampling is unavailable over HTTP, so AI tools need a provider key there.
- Modern clients receive an SSE stream only when a call emits related messages (progress); otherwise one JSON body.
