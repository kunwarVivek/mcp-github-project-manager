# src/infrastructure/http — inbound HTTP (webhooks, SSE `/events/*`)

`HttpServer.ts` is the one listener. It owns what every route shares (security
headers, CORS, rate limit, trusted-proxy client IP, inbound auth, 1 MB body
limit, traceparent, error JSON, 404/405). Endpoints are route modules in
`routes/` (`webhooks`, `events`, `health`, `oauth-metadata`, `mcp`, `a2a`, `agui`) registered in the
one ordered list `routes/index.ts` (first path+method match wins; add a feature
with one spread line). `auth: "inbound"` routes get authentication from the
server; `"public"` routes authenticate themselves. `static-files.ts` serves a
directory (ETag, traversal-safe, SPA fallback). Signature
checks live in `../events/GitHubWebhookHandler.ts`. Every default **fails
closed**; keep it that way. Full var list: `docs/CONFIGURATION.md`.

- Webhooks: HMAC-SHA256 + `timingSafeEqual`. No `WEBHOOK_SECRET` → reject,
  unless `WEBHOOK_ALLOW_UNSIGNED=true` (trusted dev only). Bad signature → 401.
- A webhook delivery is deduplicated only **after** its events are stored (store failure → 500,
  the retry is processed). An unhandled type (`ping`, `push`) or a repository outside
  configured repo + `GITHUB_REPO_ALLOWLIST`, or a signed payload whose shape is unusable, is
  `200 skipped`, never 4xx/5xx; only 401/415/413/unparseable-body failures count toward the
  failure budget (GitHub never retries a 429, and disables hooks that fail). There is no outbound webhook transport: subscriptions are `sse` or `internal`.
- A route that streams (SSE) calls `ctx.keepOpen()` before writing headers: the server-wide
  `HTTP_TIMEOUT_MS` socket timeout would otherwise destroy a quiet stream.
- Bind: `HTTP_HOST` defaults to `127.0.0.1`. Body limit 1 MB.
- `/events/*` auth (`auth/createInboundAuthenticator.ts`), bearer header only:
  `EVENTS_AUTH_TOKEN` (shared secret, read per request so rotation needs no
  restart; both sides hashed before `timingSafeEqual`) and/or OAuth 2.1
  resource server (`OAUTH_ISSUER` + `OAUTH_AUDIENCE` together; issuer must be
  https or loopback; asymmetric JWT algorithms only).
- Nothing configured → 503 "API disabled: no inbound authentication is configured". Bad credentials → 401.
  JWKS fetch failure → 503 `jwks_unavailable`.
  `EVENTS_ALLOW_UNAUTHENTICATED=true` opens it (dev only) and is **ignored**
  when real credentials are configured.
- `HTTP_ALLOWED_ORIGINS="*"` with inbound auth configured is a startup error.
- Anonymous `/health` returns `{status}` only; stats need auth.
- `X-Forwarded-For` is trusted only from `HTTP_TRUSTED_PROXIES`.
- Tests that start a loopback server must call
  `nock.enableNetConnect(<loopback matcher>)` (see `HttpServerHardening.test.ts`).
- `POST /mcp` (`MCP_HTTP_ENABLED`, ADR-016): `createMcpHandler` over a fresh
  `createMcpServer` per request; inbound auth; browser `Origin` must be on
  `HTTP_ALLOWED_ORIGINS` (403); GET/DELETE 405. The principal rides in
  `mcp/caller-context.ts` (`AsyncLocalStorage`), never a global.
- `a2a` (`A2A_ENABLED`): public agent card + `POST /a2a` JSON-RPC over the task pool;
  handler in `../a2a/`, state table in `services/a2a/pool-task-state.ts`, ADR-017.
