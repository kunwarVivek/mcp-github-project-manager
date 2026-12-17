# Deployment Guide

The server ships as an npm package (`mcp-github-project-manager`) and as a
multi-stage Docker image built on `node:26-slim`.

## Installation Options

### NPM (Recommended)

```bash
npm install -g mcp-github-project-manager
```

Requires **Node.js 22.15+**; Node 26 is the supported target (`.node-version`).

### From Source

```bash
git clone https://github.com/kunwarVivek/mcp-github-project-manager.git
cd mcp-github-project-manager
npm install        # or: pnpm install
npm run build      # or: pnpm run build
```

Both npm and pnpm are supported. `package-lock.json` and `pnpm-lock.yaml` are
both committed and kept in sync; the package manager is deliberately **not**
pinned in `package.json`.

### Docker

The `Dockerfile` is a multi-stage build on `node:26-slim`:

- **Builder** — installs dependencies with `npm ci --ignore-scripts` and runs
  `npm run build` (TypeScript → ESM, with `.js` import extensions added by the
  `postbuild` script).
- **Seed** — `FROM builder` plus `scripts/seed`; runs `scripts/seed/cli.ts`
  with tsx as uid `10001`. Build it with `--target seed`.
- **Runtime** (last stage) — installs production dependencies only (`npm ci --omit=dev`),
  copies `build/` in, and runs as the **non-root** user `mcpuser`.

```bash
# Build image
docker build -t mcp-github-project-manager .

# Run container
docker run -it \
  -e GITHUB_TOKEN=your_token \
  -e GITHUB_OWNER=your_org \
  -e GITHUB_REPO=your_repo \
  mcp-github-project-manager
```

The MCP server speaks stdio, so `docker run` without `-i` will look like it
hangs — it is waiting for the client to talk to it.

The image `ENTRYPOINT` is `build/bin.js`, so the CLI subcommands work inside
the container (`docker run ... mcp-github-project-manager auth status`).

**Credentials in containers / Kubernetes**

- *Interactive:* the image declares `VOLUME /data` and defaults
  `GITHUB_OAUTH_TOKEN_FILE=/data/github-oauth.json`, so the token store is
  persistent as soon as you mount a volume there. Log in once, then run the
  server with the same volume (tokens refresh in place):
  ```bash
  docker run -it --rm -v gpm-data:/data \
    -e GITHUB_OAUTH_CLIENT_ID=<client id> \
    mcp-github-project-manager auth login

  docker run -i --rm -v gpm-data:/data \
    -e GITHUB_OAUTH_CLIENT_ID=<client id> \
    -e GITHUB_OWNER=your_org -e GITHUB_REPO=your_repo \
    mcp-github-project-manager
  ```
  The verification URL and code are printed to stderr; open the URL on any
  device. `auth status` shows the store path and login state. Without a mounted
  volume the token lives in an anonymous volume and is lost with the container.
  With Docker Compose, use `docker compose run --rm mcp-server auth login`;
  the `mcp-data` volume is mounted at `/data`.
- *Bind mounts:* `/data` is owned by `mcpuser` (uid/gid `10001`, mode `0700`).
  Named volumes inherit that on first use; **bind mounts do not**. If you use
  `-v /host/dir:/data`, the host directory must be writable by uid `10001`
  (`sudo chown 10001:10001 /host/dir && chmod 0700 /host/dir`). The token file
  itself is created `0600`.
- *Mounted token file:* mount a pre-authorised store and point
  `GITHUB_OAUTH_TOKEN_FILE` at it. The file MUST be mode `0600` — a store
  readable by group/other is ignored.
- *Headless / CI / k8s:* prefer a GitHub App (`GITHUB_APP_*`) or a PAT via
  `SECRETS_DIR` (e.g. a mounted Secret at `/run/secrets/GITHUB_TOKEN`) over the
  device flow, which needs a human to approve a code.
- *Vertex AI Gemini:* set `GOOGLE_VERTEX_PROJECT`; credentials come from Google
  ADC — workload identity / the metadata server on GCP, or a mounted service
  account key referenced by `GOOGLE_APPLICATION_CREDENTIALS`.
- *Subscription AI (`claude-cli` / `codex-cli`):* the image does not include
  either CLI. Install it in your own image so `claude` / `codex` is on `PATH`
  (or point `CLAUDE_CLI_PATH` / `CODEX_CLI_PATH` at it), and pass
  `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) as a secret, e.g. a
  mounted `/run/secrets/CLAUDE_CODE_OAUTH_TOKEN` under `SECRETS_DIR`. For Codex,
  mount a signed-in `CODEX_HOME`. `system doctor` reports whether each CLI is
  found and logged in.
- *`/events/*`:* publishing port `3001` now also needs `EVENTS_AUTH_TOKEN` or
  `OAUTH_*` (see Security below).

### Docker Compose

`docker-compose.yml` defines one service per **profile**. Shared environment
lives in YAML anchors (`x-*` fields), so each service only states what differs.
The Dockerfile's named stages are `builder`, `seed`, `seed-ai`, `runtime-base`,
`ai-cli` and `runtime`; `runtime` is last (an alias of `runtime-base`), so a
plain `docker build .` still produces the small server image. `ai-cli` and
`seed-ai` are opt-in targets that add the Claude Code and Codex CLIs.

| Profile | Service | What it does |
|---|---|---|
| *(none)* | `mcp-server` | stdio MCP server. No HTTP listener (`SSE_ENABLED=false`). |
| `events` | `mcp-events` | Server with the webhook/SSE HTTP listener, published port, real HTTP healthcheck. |
| `remote` | `mcp-remote` | Remote MCP (`POST /mcp`) on the shared HTTP listener; see [Remote MCP](#remote-mcp). |
| `ai` | `mcp-remote-ai` | The `remote` server on the `ai-cli` image (Claude Code and Codex CLIs installed). See [AI through a CLI in Docker](#ai-through-a-cli-in-docker). |
| `seed` | `seed` | Drives the built server over stdio against the real GitHub API and seeds a scratch repo. |
| `journey` | `seed-journey` | Runs the role journeys against an existing seed run. |
| `platform` | `platform`, `seed-remote` | Server with every surface (remote MCP, events/SSE, webhooks, dashboard API and UI, AG-UI, A2A) and the seed over Streamable HTTP against it, started once `platform` is healthy. Needs `EVENTS_AUTH_TOKEN` (or `OAUTH_ISSUER`), `WEBHOOK_SECRET` and `A2A_PROJECT_ID`. |

**Default (stdio)**

```bash
docker compose up
docker compose run --rm mcp-server auth login   # OAuth store in the mcp-data volume
```

`GITHUB_TOKEN` is optional here: the OAuth store in `/data` or `GITHUB_APP_*`
variables also work (see the credential chain in
[CONFIGURATION.md](CONFIGURATION.md)). Compose passes `GITHUB_APP_ID`,
`GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_INSTALLATION_ID` and
`GITHUB_OAUTH_CLIENT_ID` through, and mounts the host directory
`SECRETS_HOST_DIR` (default `./.secrets`, one file per secret named like the
variable, e.g. `.secrets/GITHUB_TOKEN`) read-only at `/run/secrets`, which is
the container's `SECRETS_DIR`. The image also creates `/app/cache` and
`/app/audit` (default `AUDIT_LOG_PATH=/app/audit/mutations.jsonl`) owned by
uid `10001`; compose backs them with the `mcp-cache` and `mcp-audit` volumes.
The `health_check` action reports the failure reason (bad credentials, missing
scope, rate limited, network), the credential tier and source, the
authenticated user, and the REST and GraphQL rate-limit buckets. The healthcheck only checks the process,
because stdio mode has no listener.

Every server profile forwards the same operator controls from your shell or
`.env`: `GITHUB_REPO_ALLOWLIST`, `MCP_READ_ONLY`, `MCP_DENY_ACTIONS`,
`MCP_TOOL_PRESET`, `MCP_TOOL_GROUPS`, `AUDIT_LOG_ENABLED`,
`AGENT_RECLAIM_ENABLED` / `AGENT_RECLAIM_INTERVAL_MS`,
`INSIGHT_PUSH_INTERVAL_MS`, `RATE_LIMIT_FLOOR` and `OTEL_*`; all AI settings
(`AI_<ROLE>_PROVIDER|MODEL|BASE_URL|API_KEY`, `AI_CLI_*`, `CLAUDE_CLI_PATH`,
`CODEX_CLI_PATH`, `GOOGLE_VERTEX_*`); and, on `events` and `remote`, the
inbound HTTP settings (`EVENTS_AUTH_TOKEN`, `OAUTH_*`, `HTTP_*`,
`DASHBOARD_ENABLED`, `AGUI_ENABLED`, `A2A_*`). An unset variable keeps the
server's own default. `AUDIT_LOG_PATH` and `CACHE_DIRECTORY` are fixed by the
image to its writable volumes.

**`events` profile**

```bash
EVENTS_AUTH_TOKEN=$(openssl rand -hex 32) WEBHOOK_SECRET=$(openssl rand -hex 32) \
  docker compose --profile events up -d mcp-events
```

- `EVENTS_AUTH_TOKEN` guards `/events/*` (bearer header). `WEBHOOK_SECRET`
  verifies GitHub's HMAC signature on webhooks. The container exits at start
  with a message if either is empty.
- The listener binds `0.0.0.0` inside the container and the port
  (`HTTP_PORT`, default `3001`) is published. Put TLS and network
  restrictions in front of it; do not expose it bare to the internet.
- Healthcheck: `GET /health`. Anonymous callers get `{status}` only; stats need
  the bearer token.
- `HTTP_ALLOWED_ORIGINS="*"` together with inbound auth is a startup error.

**`seed` profile**

```bash
GITHUB_TOKEN=$(gh auth token) docker compose --profile seed run --rm seed
GITHUB_TOKEN=$(gh auth token) SEED_TIER=full docker compose --profile seed run --rm seed
```

- `GITHUB_TOKEN` is required (the container exits with a message if empty).
  The seed writes **live data**: point it at a throwaway repo with
  `SEED_GITHUB_OWNER` / `SEED_GITHUB_REPO` (defaults `kunwarVivek` /
  `mcp-gpm-e2e-scratch`).
- `SEED_TIER` is `smoke` (default, at most ~400 GraphQL points) or `full`
  (at most ~3,000).
- Artifacts (`manifest.json`, `calls.jsonl`, `summary.json`, `report.md`) land in
  `./.seed/runs/<runId>/` on the host; `./.seed` is bind-mounted at
  `/app/.seed`. The container runs as uid `10001`, so the host directory must
  be writable by that uid. Create it yourself (`mkdir -p .seed`) or Docker
  creates it root-owned.
- Exit code: 0 all green, 1 a domain or journey failed, 2 usage/preflight error.
- AI journeys: `SEED_TARGET=seed-ai` builds the seed on the image with the AI
  CLIs (see below), e.g.
  `SEED_TARGET=seed-ai AI_MAIN_PROVIDER=claude-cli GITHUB_TOKEN=$(gh auth token) docker compose --profile seed run --rm seed`.
  `SEED_TARGET` applies to `seed-journey` too.

**`journey` profile**

```bash
GITHUB_TOKEN=$(gh auth token) docker compose --profile journey run --rm seed-journey
GITHUB_TOKEN=$(gh auth token) SEED_RUN_ID=<runId> docker compose --profile journey run --rm seed-journey
```

Uses the `.seed` manifest of `SEED_RUN_ID` (default `latest`).

**Cleanup and report** reuse the `seed` service with a different command:

```bash
GITHUB_TOKEN=$(gh auth token) docker compose --profile seed run --rm seed cleanup --run-id <runId>
GITHUB_TOKEN=$(gh auth token) docker compose --profile seed run --rm seed report --run-id latest
```

The seed image alone: `docker build --target seed -t gpm-seed .`.
See [CONFIGURATION.md](CONFIGURATION.md#docker-configuration) for the
environment variables.

#### AI through a CLI in Docker

The default image bundles no AI CLI. To run roles on your Claude Code or Codex
subscription (no API key), use the opt-in targets:

| Target | Built from | Use |
|---|---|---|
| `ai-cli` | the server image | `docker build --target ai-cli -t gpm-ai-cli .`, or compose profile `ai` (`mcp-remote-ai`) |
| `seed-ai` | `seed` | `docker build --target seed-ai -t gpm-seed-ai .`, or `SEED_TARGET=seed-ai` with the `seed` / `journey` profiles |

Both install `@anthropic-ai/claude-code` and `@openai/codex` globally
(override with build args `CLAUDE_CODE_VERSION` / `CODEX_VERSION`) and give uid
`10001` a writable `HOME`. The `runtime` target is unchanged.

Claude Code in a container has no browser to log in with. Mint a long-lived
token once, on a machine where you are signed in, and hand it over as a secret
file (it is read through the secret chain, never from plain env, and never
logged):

```bash
claude setup-token                      # prints the token
mkdir -p .secrets && umask 077
printf %s "<token>" > .secrets/CLAUDE_CODE_OAUTH_TOKEN
AI_MAIN_PROVIDER=claude-cli EVENTS_AUTH_TOKEN=$(openssl rand -hex 32) \
  docker compose --profile ai up -d mcp-remote-ai
```

`SECRETS_HOST_DIR` (default `./.secrets`) is mounted read-only at
`/run/secrets`. Unset `ANTHROPIC_API_KEY` for that container if you want the
subscription: Claude Code prefers the key when it is set. Codex keeps its login
under `HOME`, which is not persisted by default; prefer `claude-cli` in
containers, or mount a volume at `/home/mcpuser/.codex` after `codex login`.
`system doctor` reports a selected CLI that is missing or logged out and the
fix for Docker.

## MCP Client Configuration

### Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "github-project-manager": {
      "command": "npx",
      "args": ["-y", "mcp-github-project-manager"],
      "env": {
        "GITHUB_TOKEN": "your_github_token",
        "GITHUB_OWNER": "your_org",
        "GITHUB_REPO": "your_repo"
      }
    }
  }
}
```

### With AI Features

```json
{
  "mcpServers": {
    "github-project-manager": {
      "command": "npx",
      "args": ["-y", "mcp-github-project-manager"],
      "env": {
        "GITHUB_TOKEN": "your_github_token",
        "GITHUB_OWNER": "your_org",
        "GITHUB_REPO": "your_repo",
        "ANTHROPIC_API_KEY": "your_anthropic_key",
        "AI_MAIN_MODEL": "your_main_model"
      }
    }
  }
}
```

There are no built-in default models — configure the model names you want to
use. See [CONFIGURATION.md](CONFIGURATION.md#per-role-ai-provider-configuration)
for per-provider overrides.

## HTTP surfaces

One listener (`HTTP_PORT`, default `3001`, bound to `HTTP_HOST`, loopback by default) serves every
HTTP feature. It starts when any of the flags below is on. Every `inbound` route needs
`Authorization: Bearer` (`EVENTS_AUTH_TOKEN`, whose callers share the principal `shared-token`, or OAuth 2.1); with no authenticator configured it answers
`503` "API disabled: no inbound authentication is configured". `HTTP_ALLOWED_ORIGINS`, `HTTP_RATE_LIMIT` /
`HTTP_RATE_WINDOW_MS`, `HTTP_TIMEOUT_MS` and `HTTP_TRUSTED_PROXIES` apply to all of them.

| Surface | Routes | Enabled by | Auth | Docs |
|---|---|---|---|---|
| Health | `GET /health` | always | public (detail only with a credential) | [Docker Compose](#docker-compose) |
| GitHub webhooks | `POST /webhooks/github` | `WEBHOOK_SECRET` | HMAC signature | [persistence-and-events](features/persistence-and-events.md), [copilot-worker](features/copilot-worker.md#webhook-driven-sync) |
| Events | `GET /events/stream` (SSE), `POST /events/subscribe`, `DELETE /events/subscribe/:id`, `GET /events/replay/:ts`, `GET /events/recent` | `SSE_ENABLED` (stream); the rest with the server | inbound | [persistence-and-events](features/persistence-and-events.md) |
| Remote MCP | `POST /mcp` | `MCP_HTTP_ENABLED` | inbound | [below](#remote-mcp), [ADR-016](adr/016-remote-mcp-streamable-http.md) |
| A2A | `GET /.well-known/agent-card.json` (public), `POST /a2a` | `A2A_ENABLED` + `A2A_PROJECT_ID` | card public, RPC inbound | [features/a2a.md](features/a2a.md) |
| AG-UI | `POST /agui` (SSE) | `AGUI_ENABLED` | inbound | [features/ag-ui.md](features/ag-ui.md) |
| Dashboard API | `GET /api/v1/*` | `DASHBOARD_ENABLED` | inbound | [features/dashboard-api.md](features/dashboard-api.md) |
| Dashboard UI | `/ui` (static SPA, needs the UI build) | `DASHBOARD_ENABLED` | assets public, data calls inbound | [features/dashboard-ui.md](features/dashboard-ui.md) |

Every variable is in [CONFIGURATION.md](CONFIGURATION.md). Behind a TLS-terminating proxy, list its IP in
`HTTP_TRUSTED_PROXIES` and set `A2A_PUBLIC_URL` / `OAUTH_RESOURCE_URL` to the public URLs.

## Remote MCP

One shared server for many clients: the same 21 tools, prompts, resources, policy and audit as stdio, served as stateless Streamable HTTP (MCP 2026-07-28; 2025-era clients are served statelessly too) at `POST /mcp`. Decision record: [ADR-016](adr/016-remote-mcp-streamable-http.md).

Enable it and authenticate callers:

```bash
MCP_HTTP_ENABLED=true
HTTP_HOST=0.0.0.0                      # inside a container / to accept remote clients
EVENTS_AUTH_TOKEN=...                  # or a file $SECRETS_DIR/EVENTS_AUTH_TOKEN; or OAUTH_ISSUER + OAUTH_AUDIENCE
HTTP_ALLOWED_ORIGINS=https://app.example.com   # only for browser clients
```

- `/mcp` requires `Authorization: Bearer`. Without credentials: `401` with a `WWW-Authenticate` challenge; with no authenticator configured: `503`. Terminate TLS in front of the server and list the proxy in `HTTP_TRUSTED_PROXIES`.
- A request with an `Origin` header that is not on `HTTP_ALLOWED_ORIGINS` gets `403`. Non-browser clients send none.
- With OAuth, set `OAUTH_RESOURCE_URL=https://mcp.example.com/mcp` so the RFC 9728 metadata (`/.well-known/oauth-protected-resource/mcp`) and the challenge advertise `/mcp` as the resource. The token `sub` becomes the audit actor.
- `GET`/`DELETE /mcp` are `405`: there are no sessions and no standing stream. MCP sampling is unavailable here, so AI tools need a provider key or a CLI provider.
- `/mcp` requests count against `HTTP_RATE_LIMIT` (per client IP).

Docker Compose profile `remote` (runtime image, `HTTP_HOST=0.0.0.0`, `MCP_HTTP_ENABLED=true`, healthcheck on `/health`); it refuses to start without a credential:

```bash
mkdir -p .secrets && printf '%s' "$(openssl rand -hex 32)" > .secrets/EVENTS_AUTH_TOKEN
GITHUB_TOKEN=$(gh auth token) GITHUB_OWNER=acme GITHUB_REPO=platform \
  docker compose --profile remote up -d mcp-remote
```

Client configuration (Claude Code `.mcp.json`; any Streamable HTTP client works the same way):

```json
{
  "mcpServers": {
    "github-project-manager": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${MCP_TOKEN}" }
    }
  }
}
```

## Environment Variables

### Required

| Variable | Description |
|----------|-------------|
| `GITHUB_OWNER` | GitHub username or organization |
| `GITHUB_REPO` | Repository name |

Optional: `PROJECT_ID` (a GitHub Project v2 node id, `PVT_...`) is the default project for every call that omits `projectId`.

`GITHUB_TOKEN` is **not** required. Credentials resolve per tool call, first hit
wins: GitHub App installation (`GITHUB_APP_*`) → `--token` CLI flag →
`$SECRETS_DIR/GITHUB_TOKEN` file → `GITHUB_TOKEN` env var → stored OAuth token
(`auth login`) → `gh auth token`. A working `gh` login needs no configuration at
all; disable that fallback with `GH_CLI_TOKEN_FALLBACK=false`. With none
available the server fails fast at startup.

### Optional (GitHub App auth)

| Variable | Description |
|----------|-------------|
| `GITHUB_APP_ID` | App ID — highest-priority credential when all three App values are set |
| `GITHUB_APP_PRIVATE_KEY` | App private key |
| `GITHUB_APP_INSTALLATION_ID` | Installation ID |

A partial App configuration falls through to the next credential rather than failing.

### Optional (AI Features)

| Variable | Description |
|----------|-------------|
| `ANTHROPIC_API_KEY` | Anthropic API key |
| `OPENAI_API_KEY` | OpenAI API key |
| `GOOGLE_API_KEY` | Google AI API key |
| `PERPLEXITY_API_KEY` | Perplexity API key |
| `AI_MAIN_MODEL` / `AI_PRD_MODEL` / `AI_RESEARCH_MODEL` / `AI_FALLBACK_MODEL` | Model per role (no defaults) |
| `AI_<ROLE>_PROVIDER` / `AI_<ROLE>_API_KEY` / `AI_<ROLE>_BASE_URL` | Per-role provider, key and endpoint override |

### Optional (Advanced)

| Variable | Description |
|----------|-------------|
| `LOG_LEVEL` | Logging level: `debug`, `info`, `warn`, `error` |
| `LOG_FORMAT` | Log output format: `json`, `text` (default: `text`) |
| `MCP_TOOL_GROUPS` | Comma-separated **group names** to expose: `all` (default), `core`, `ai`, `agents`, `events`, `system`. A tool name here exposes nothing. Only `discover_tools` is always exposed. |
| `CACHE_DIRECTORY` | Directory for the event store (`<dir>/events`, default: `.mcp-cache`) |
| `SECRETS_DIR` | Load secrets from mounted files (Docker/k8s `/run/secrets`); precedes env vars |
| `WEBHOOK_SECRET` | Webhook HMAC secret (signature validation fails closed) |
| `WEBHOOK_ALLOW_UNSIGNED` | Accept unsigned webhooks when no secret is set — trusted dev only |
| `HTTP_PORT` | HTTP server port (default: 3001) |
| `HTTP_HOST` | Bind address (default: `127.0.0.1`). Set `0.0.0.0` explicitly to expose the listener; containers publishing the port need it |
| `HTTP_TRUSTED_PROXIES` | Comma-separated proxy IPs whose `X-Forwarded-For` is trusted for rate limiting (default: none) |
| `EVENTS_AUTH_TOKEN` | Bearer token required on `/events/*`; unset => those routes return 503 |
| `EVENTS_ALLOW_UNAUTHENTICATED` | Serve `/events/*` without a token — trusted dev only (default: `false`) |
| `SSE_ENABLED` | Enable Server-Sent Events (default: `true`) |
| `GITHUB_APP_ID` / `GITHUB_APP_PRIVATE_KEY` / `GITHUB_APP_INSTALLATION_ID` | GitHub App installation auth; outranks the PAT when all three are set (`GITHUB_TOKEN` is then not required) |
| `RATE_LIMIT_FLOOR` | Remaining GraphQL points below which the client backs off proactively (default: `100`) |
| `AUDIT_LOG_ENABLED` / `AUDIT_LOG_PATH` | Append-only redacted JSONL audit of state-changing tool calls (on by default, `AUDIT_LOG_ENABLED=false` turns it off; default path: `.mcp-audit/mutations.jsonl`); mount the directory on a persistent volume if you want it to survive restarts |
| `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_SERVICE_NAME` | Opt-in OpenTelemetry tracing (`tool.<name>` spans); nothing is exported when the endpoint is unset |

The full list lives in [CONFIGURATION.md](CONFIGURATION.md). Release 7.0.0 removed the resource cache and the background GitHub sync, so the sync and cache-size settings no longer exist; see [persistence and events](features/persistence-and-events.md).

### Optional (OAuth device flow)

| Variable | Description |
|----------|-------------|
| `GITHUB_OAUTH_CLIENT_ID` | Client ID of an OAuth App / GitHub App with Device Flow enabled (required for `auth login` and for using a stored token) |
| `GITHUB_OAUTH_CLIENT_SECRET` | Only used to revoke the token on `auth logout` |
| `GITHUB_OAUTH_SCOPES` | Requested scopes (default `repo project read:org`) |
| `GITHUB_OAUTH_TOKEN_FILE` | Token store path (default `$XDG_CONFIG_HOME/mcp-github-project-manager/github-oauth.json`; file must be `0600`) |

### Optional (inbound `/events/*` auth)

| Variable | Description |
|----------|-------------|
| `EVENTS_AUTH_TOKEN` | Shared bearer token for `/events/*` |
| `OAUTH_ISSUER` / `OAUTH_AUDIENCE` | OAuth 2.1 resource server (audience required with issuer) |
| `OAUTH_JWKS_URI` / `OAUTH_REQUIRED_SCOPES` / `OAUTH_RESOURCE_URL` | Optional JWKS override, required scopes, RFC 9728 resource URL |
| `EVENTS_ALLOW_UNAUTHENTICATED` | Opt out of `/events/*` auth (trusted dev only) |

### Optional (Gemini via Vertex AI)

| Variable | Description |
|----------|-------------|
| `GOOGLE_VERTEX_PROJECT` | GCP project; enables the `google-vertex` provider |
| `GOOGLE_VERTEX_LOCATION` | Region (default `us-central1`) |
| `GOOGLE_APPLICATION_CREDENTIALS` | ADC service-account key path; on GKE/Cloud Run prefer workload identity / the metadata server and leave it unset |

## GitHub Token Scopes

Required scopes if you use a Personal Access Token (one option among several):

- `repo` - Full repository access
- `project` - Project board access
- `write:org` - Organization write access (for org projects)
- `workflow` - Required for the `manage_workflows` tool

## Production Considerations

### Single-writer deployment

Decision state (agent registry, claims, budgets, unpaid debits, insight state, team policy) lives on the `agent-registry` branch and in GitHub issues and project fields, so several server instances may share it. The **event history** and the **mutation audit log** are per-instance files (under the events storage directory): run one process per directory, because two writers would interleave a day's file and each instance sees only its own webhooks. See the [state-of-record map](architecture.md#state-of-record-map).

### Resource Limits

The server is designed for single-user operation. For multi-user scenarios:

- Deploy separate instances per user
- Use container orchestration (K8s, ECS)
- Configure appropriate memory limits (512MB minimum)

### State and the event store

There is no local resource cache: reads go to GitHub, and decision state lives
on GitHub (issues, projects, the `agent-registry` branch). The one local store
is the event history under `CACHE_DIRECTORY/events`:

- Mount `CACHE_DIRECTORY` on a persistent volume if events must survive a restart
- Run one server process per event directory (see [persistence and events](features/persistence-and-events.md))
- Memory and retention are bounded by `MAX_EVENTS_IN_MEMORY` and `EVENT_RETENTION_DAYS`

### Rate Limiting

GitHub API has rate limits:

- 5,000 requests/hour for authenticated requests (GraphQL is metered in points)
- One `GitHubRequestExecutor` gates every call on the shared rate-limit budget and
  waits for the reset once the remaining quota is below `RATE_LIMIT_FLOOR`
- It retries transient failures (up to 3 attempts) with GitHub-aware backoff
- A circuit breaker protects AI provider calls against cascading failures

### Security

- Webhook signature validation **fails closed**: with no `WEBHOOK_SECRET`,
  webhooks are rejected unless `WEBHOOK_ALLOW_UNSIGNED=true` (trusted dev only).
- The HTTP listener binds `127.0.0.1` by default; `/events/*` requires
  `Authorization: Bearer $EVENTS_AUTH_TOKEN` and returns 503 when no token is
  configured (opt out with `EVENTS_ALLOW_UNAUTHENTICATED=true`, dev only).
- `X-Forwarded-For` is ignored for rate limiting unless the socket peer is listed
  in `HTTP_TRUSTED_PROXIES`.
- Logs are redacted — token/secret-shaped keys are stripped and credential-shaped
  values (GitHub/API tokens, JWTs) are scrubbed from every log sink; the GitHub
  config object holds no token material.
- The Docker image runs as the non-root user `mcpuser`.
- **Breaking:** `/events/stream`, `/events/subscribe`, `/events/replay/:id` and
  `/events/recent` require `Authorization: Bearer`. Set `EVENTS_AUTH_TOKEN` or
  the `OAUTH_ISSUER` + `OAUTH_AUDIENCE` resource-server settings; with neither,
  they return `503` ("API disabled: no inbound authentication is configured"), and with an authenticator
  configured missing/invalid credentials return `401`.
  `EVENTS_ALLOW_UNAUTHENTICATED=true` opts out (trusted dev only).
  `POST /webhooks/github` is unchanged (HMAC only).
- **Behind a reverse proxy / load balancer:** list the proxy's exact IP(s) in
  `HTTP_TRUSTED_PROXIES`. The rate limiter otherwise keys on the socket peer
  address and ignores `X-Forwarded-For`, so all clients would share the proxy's
  bucket.
- `HTTP_ALLOWED_ORIGINS=*` aborts startup while `EVENTS_AUTH_TOKEN` or
  `OAUTH_ISSUER` is set; list exact origins.
- **Breaking:** anonymous `/health` now returns only `{"status":"healthy"}`;
  full stats need a bearer token. Probes that only check status are unaffected.
  See [CONFIGURATION.md](CONFIGURATION.md#inbound-http-authentication-events).

## Troubleshooting

### Connection Issues

```bash
# Test GitHub token
curl -H "Authorization: token YOUR_TOKEN" https://api.github.com/user

# Verify MCP server starts
npx -y mcp-github-project-manager --help
```

### Permission Errors

Ensure your token has the required scopes:

```bash
# Check token scopes
curl -I -H "Authorization: token YOUR_TOKEN" https://api.github.com/user
# Look for X-OAuth-Scopes header
```

See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) for more solutions.
