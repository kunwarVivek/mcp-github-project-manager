# Configuration Guide

This document provides complete configuration reference for the MCP GitHub Project Manager.

## Overview

The MCP GitHub Project Manager can be configured through:
1. Environment variables (recommended for production)
2. `.env` file (for local development)
3. MCP client configuration (Claude, Cursor, VS Code, etc.)
4. Command-line arguments

Configuration sources are applied in this order of precedence (highest first):
1. Command-line arguments (`--token`, `--owner`, `--repo`)
2. File-mounted secrets (`SECRETS_DIR/<NAME>`)
3. Environment variables (including anything loaded from a `.env` file)

> Startup validation runs against the **resolved** configuration, not raw
> `process.env`. A token supplied only by file or CLI flag still satisfies the
> required-field check.

---

## Required Environment Variables

### GitHub Configuration

Only the repository coordinates are required. **`GITHUB_TOKEN` is no longer
required** — App-only, OAuth-only and `gh`-only setups boot fine.

| Variable | Description | Example |
|----------|-------------|---------|
| `GITHUB_OWNER` | GitHub username or organization | `your-username` |
| `GITHUB_REPO` | Repository name | `my-project` |
| `GITHUB_REPO_ALLOWLIST` | Optional. Comma-separated `owner/repo` or `owner/*` entries for additional repositories a call may target via `repo`. Unset = only `GITHUB_OWNER/GITHUB_REPO`. A repository outside the list is rejected before any request is made. | `acme/api,acme/*` |
| `GITHUB_REQUEST_TIMEOUT_MS` | Optional. Deadline in milliseconds for one GitHub request (REST and GraphQL), counting any replays of a failure that happened before the request was sent. Default `20000`; `0` disables it; an invalid value falls back to the default. A read that hits it is retried once, then refused as `GITHUB_UNREACHABLE`; a write is refused as `GITHUB_OUTCOME_UNKNOWN` (read the resource back before retrying). | `20000` |

`GITHUB_REPO_ALLOWLIST` also fences projects: a `projectId` a call (MCP tools or the dashboard API) names must belong to `GITHUB_OWNER` or to an owner that appears in an allow-list entry (`acme/api` or `acme/*` both allow `acme`'s projects), and so must the `owner` / `org` given to `manage_project`. Anything else is refused with `PROJECT_NOT_ALLOWED` (MCP: an error result listing the allowed owners; dashboard: HTTP 403 with `code: "PROJECT_NOT_ALLOWED"`), and the dashboard project switcher lists only allowed projects. A project's owner is looked up once per process. To allow another owner's projects, add `owner/*` to `GITHUB_REPO_ALLOWLIST` and restart.

#### GitHub Credential Chain

Credentials are resolved per tool call; the first hit wins:

1. **GitHub App installation** — `GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY` + `GITHUB_APP_INSTALLATION_ID` (a partial config falls through to the next tier)
2. `--token` CLI flag
3. `$SECRETS_DIR/GITHUB_TOKEN` file (when `SECRETS_DIR` is set)
4. `GITHUB_TOKEN` environment variable
5. Stored OAuth token from `mcp-github-project-manager auth login` (see [OAuth device flow](#oauth-device-flow-auth-login))
6. `gh auth token` — a working `gh` CLI login means **no configuration at all** (see [GitHub CLI tier](#github-cli-tier-gh))

If nothing resolves, startup fails fast and lists all methods. The `gh`
fallback can be disabled with `GH_CLI_TOKEN_FALLBACK=false`; it is also off
under `NODE_ENV=test`, so tests never shell out.

Static tokens are rotation-aware: a `SECRETS_DIR` file or env token rewritten
while the server runs is used on the next request (only the tier that won is
re-read). The `--token` flag is constant for the process. The `gh` token is
cached for 60 s and re-read when GitHub answers `401` (see below).

With `--verbose` the banner prints `auth: <mode> (<source>)` and never token
characters. Modes: `app-installation`, `token`, `oauth-user`. Sources:
`github-app`, `cli-flag`, `secrets-dir`, `env`, `oauth-store`, `gh-cli`, `test`.
The `github://config` MCP resource reports `auth: {configured, mode, source}`.

#### GitHub CLI tier (`gh`)

The server runs `gh auth token --hostname github.com` (argument array, 5 s
timeout, stderr discarded) — no OAuth app or token configuration needed.

- **Freshness:** the result is cached for 60 s, so `gh auth refresh`, `gh auth switch` or a re-login is picked up without restarting. When GitHub answers `401` for a gh-sourced credential the token is re-read at once and the request retried **once**, only if the token changed. A failed read (gh missing / logged out) is retried on the next 60 s window rather than cached forever.
- **Account:** gh's active account by default. Set `GH_CLI_USER=<login>` (also honoured from `SECRETS_DIR`) to pass `--user <login>` and pin a specific account. Only `github.com` is supported (no GitHub Enterprise Server).
- **Scopes:** full functionality needs `repo` and `project`; `read:org` is recommended for organization projects. gh's default login grants only `repo, read:org, gist`, so `project` is usually missing. The token is still used, but the server logs one startup warning naming the account and the fix, and GitHub errors caused by a missing scope get the same hint appended on gh-sourced credentials:

  ```bash
  gh auth refresh -h github.com -s project
  ```

  `gh auth refresh` only acts on gh's *active* account; with `GH_CLI_USER` pinning an inactive account the hint is `gh auth switch -h github.com -u <login> && gh auth refresh -h github.com -s project`. Fine-grained tokens do not report scopes, so no warning is given for them.
- **`mcp-github-project-manager auth login --gh`:** zero-registration setup. Errors with an install hint (exit `1`) if `gh` is missing; if gh is logged in it checks the scopes and runs `gh auth refresh -h github.com -s project,read:org` when any are missing; if not logged in it runs `gh auth login -h github.com -s repo,project,read:org --web`. gh runs interactively with its stdout redirected to our stderr; afterwards the account and scopes are re-read and printed, and you are told if a higher-priority credential (App, `--token`, `SECRETS_DIR`, `GITHUB_TOKEN`, stored OAuth login) would shadow gh and how to clear it. `--gh` cannot be combined with `--client-id` or `--scopes` (usage error, exit `2`). With `GH_CLI_USER` set to an account that is not gh's active one, the command stops and tells you to run `gh auth switch` first.
- **`auth status`** adds a gh section: gh installed, account (and whether `GH_CLI_USER` pinned it), scopes, missing required/recommended scopes with the fix command, and the **effective credential** the server would use, noting when a higher tier shadows gh.

#### GitHub App Authentication (tier 1)

| Variable | Description |
|----------|-------------|
| `GITHUB_APP_ID` | App ID |
| `GITHUB_APP_PRIVATE_KEY` | App private key (literal `\n` escapes are converted to newlines) |
| `GITHUB_APP_INSTALLATION_ID` | Installation ID |

A **partial** App configuration falls through to the remaining tiers rather
than failing, so a half-set environment cannot lock the server out.

#### OAuth device flow (`auth login`)

Sign in with your own GitHub account — no PAT to create or paste.

```bash
export GITHUB_OAUTH_CLIENT_ID=<client id>
mcp-github-project-manager auth login [--client-id <id>] [--scopes "<s>"] [-e <env-file>]
mcp-github-project-manager auth login --gh        # no OAuth app: use the GitHub CLI
mcp-github-project-manager auth status
mcp-github-project-manager auth logout
```

**Setup:** create an OAuth App (Settings → Developer settings → OAuth Apps) or
a GitHub App, enable **Device Flow**, and copy its Client ID.

To walk through registering both app types, creating throwaway Projects v2 and logging in against them, run `scripts/wizards/oauth-live-verify.sh`.

- `auth login` prints the verification URL and user code to **stderr**, polls at GitHub's interval (honouring `slow_down`), then saves the token and the `GET /user` login.
- `auth status` prints to stdout: store path, mode, login, client id, scopes, token kind (non-expiring vs expiring + refresh), expiry and a permission check. It also prints the [GitHub CLI section](#github-cli-tier-gh). Exit code follows the **effective credential** (the server's exact precedence): `0` when any tier yields a usable credential (App, env/`SECRETS_DIR` token, a valid or refreshable stored login, or gh), `1` when none is found or the only candidate is unusable (e.g. an expired stored login with no refresh, unreadable store, insecure permissions), `2` on a usage error. A missing gh scope never changes it (an under-scoped token still exits `0`). It never prints a token.
- `auth logout` revokes via `DELETE /applications/{client_id}/token` when `GITHUB_OAUTH_CLIENT_SECRET` is set; otherwise it prints the manual revocation URL `https://github.com/settings/connections/applications/<client_id>`. The local file is always deleted.
- Exit codes: `0` ok, `1` failure, `2` usage error. Auth commands need no `GITHUB_TOKEN`/`GITHUB_OWNER`/`GITHUB_REPO`.
- The `auth` subcommands live in `build/bin.js` (the package `bin`, `npm start`, Docker ENTRYPOINT). `node build/index.js` still starts the server but has no `auth` subcommands.

| Variable | Default | Description |
|----------|---------|-------------|
| `GITHUB_OAUTH_CLIENT_ID` | _(unset)_ | **Required** for login and for using a stored token (a token stored for a different client id is ignored) |
| `GITHUB_OAUTH_CLIENT_SECRET` | _(unset)_ | Optional; only used to revoke on logout. Device-flow refresh does not need it |
| `GITHUB_OAUTH_SCOPES` | `repo project read:org` | Requested scopes (ignored by GitHub Apps, which use App permissions) |
| `GITHUB_OAUTH_TOKEN_FILE` | `$XDG_CONFIG_HOME/mcp-github-project-manager/github-oauth.json` (fallback `~/.config/...`) | Token store location |

These are resolved via `SECRETS_DIR` then environment.

**Store security:** directory `0700`, file `0600`, atomic writes. A store file
readable by group/other is **ignored** (`auth status` shows `INSECURE`; fix with
`chmod 600` or log in again).

**Client types (auto-detected):**

- *OAuth App* → non-expiring token.
- *GitHub App* (user-to-server, expiring tokens enabled) → 8 h access token plus a ~6-month single-use refresh token, refreshed lazily (single-flight), persisted back to the store; another process's rotation is picked up. Expired and unrefreshable → an error telling you to run `auth login`.

> **Caveat [inference]:** GitHub's Projects API docs list only classic PATs and
> installation tokens, so GitHub App *user* tokens may not reach user-owned
> Projects v2. Use an OAuth App with the `project` scope for user-owned projects.

References: [device flow](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#device-flow),
[refreshing user access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens).

#### Personal access token (`GITHUB_TOKEN`) — one option

A GitHub personal access token with the following scopes:

| Scope | Purpose |
|-------|---------|
| `repo` | Full repository access (issues, projects, code) |
| `project` | Project board access (read/write) |
| `write:org` | Organization project access (if using org projects) |
| `admin:org` | Required for some organization operations |
| `workflow` | Required for workflow-related operations |

**How to create a GitHub token:**

1. Go to GitHub Settings > Developer settings > Personal access tokens
2. Click "Generate new token (classic)" or use Fine-grained tokens
3. Select the required scopes listed above
4. Copy the token and set it as `GITHUB_TOKEN`

**Security Note:** Never commit your token to version control. Use environment variables or a `.env` file (added to `.gitignore`).

---

## Optional Environment Variables

### AI Provider Configuration

At least one AI API key (or a signed-in local CLI, see [Subscription AI](#subscription-ai-through-a-local-cli-claude-cli-codex-cli)) is required for AI-powered features (PRD generation, task analysis, etc.).

| Variable | Provider | Purpose |
|----------|----------|---------|
| `ANTHROPIC_API_KEY` | Anthropic | Claude models for complex reasoning |
| `OPENAI_API_KEY` | OpenAI | GPT models for general AI tasks |
| `GOOGLE_API_KEY` | Google | Gemini models |
| `PERPLEXITY_API_KEY` | Perplexity | Research and analysis tasks |

**Provider selection:** there is no hardcoded provider order and no default
model. Each AI role (`main`, `research`, `fallback`, `prd`) is configured
independently — see [Per-Role AI Provider Configuration](#per-role-ai-provider-configuration).
A role with a key but no model is left unconfigured and the server warns rather
than silently picking a model.

### AI Model Configuration

No models are configured by default — set the ones you want to use. If a
role has an API key but no model configured, the server warns instead of
silently picking a default model.

| Variable | Default | Description |
|----------|---------|-------------|
| `AI_MAIN_MODEL` | _(none)_ | Primary model for complex tasks |
| `AI_RESEARCH_MODEL` | _(none)_ | Model for research tasks |
| `AI_FALLBACK_MODEL` | _(none)_ | Fallback when primary unavailable |
| `AI_PRD_MODEL` | _(none)_ | Model for PRD generation |

### Per-Role AI Provider Configuration

Beyond the global `*_API_KEY` variables and `AI_*_MODEL` names above, each AI
model role can be configured **independently** — its own provider, API key,
base URL, and model. This lets you mix providers per task: e.g. a cheap
OpenRouter model for everyday work, direct Anthropic for PRD generation, and
a local Ollama instance as an offline fallback.

The pattern is `AI_<ROLE>_<SETTING>`, where `<ROLE>` is one of `MAIN`,
`RESEARCH`, `FALLBACK`, or `PRD`:

| Variable | Description |
|----------|-------------|
| `AI_MAIN_PROVIDER` / `AI_RESEARCH_PROVIDER` / `AI_FALLBACK_PROVIDER` / `AI_PRD_PROVIDER` | Provider for this role: `anthropic`, `openai`, `google`, `google-vertex` (see [Gemini via Vertex AI](#gemini-via-vertex-ai-google-adc)), `perplexity`, `openai-compatible`, or a local CLI (`claude-cli`, `codex-cli`: see [Subscription AI](#subscription-ai-through-a-local-cli-claude-cli-codex-cli)) |
| `AI_MAIN_API_KEY` / `AI_RESEARCH_API_KEY` / `AI_FALLBACK_API_KEY` / `AI_PRD_API_KEY` | API key for this role, overrides the global `*_API_KEY` |
| `AI_MAIN_BASE_URL` / `AI_RESEARCH_BASE_URL` / `AI_FALLBACK_BASE_URL` / `AI_PRD_BASE_URL` | Custom endpoint for this role (required for `openai-compatible`) |
| `AI_MAIN_MODEL` / `AI_RESEARCH_MODEL` / `AI_FALLBACK_MODEL` / `AI_PRD_MODEL` | Model name for this role |

**Resolution order** for each role:
1. **API key:** the role-specific `AI_<ROLE>_API_KEY` if set, otherwise the
   global key for that provider (e.g. `ANTHROPIC_API_KEY`).
2. **Provider:** the role-specific `AI_<ROLE>_PROVIDER` if set, otherwise
   inferred from the role's model name prefix (e.g. a model starting with
   `claude-` resolves to `anthropic`, `gpt-`/`o1-` to `openai`, `gemini-` to
   `google`, `sonar-` to `perplexity`).
3. If neither a role-specific nor a matching global key is configured, that
   role is left unconfigured — AI features for it degrade gracefully instead
   of falling back to a hardcoded default model.

**The `openai-compatible` provider** uses the OpenAI wire protocol against a
custom `AI_<ROLE>_BASE_URL`, so it works with any OpenAI-protocol endpoint:
OpenRouter, Together AI, Groq, Ollama, LM Studio, Azure OpenAI, and others.

**Example 1 — OpenRouter for daily tasks, direct Anthropic for PRDs:**

```env
AI_MAIN_PROVIDER=openai-compatible
AI_MAIN_BASE_URL=https://openrouter.ai/api/v1
AI_MAIN_API_KEY=sk-or-v1-your-openrouter-key
AI_MAIN_MODEL=deepseek/deepseek-chat

AI_PRD_PROVIDER=anthropic
AI_PRD_API_KEY=sk-ant-your-anthropic-key
AI_PRD_MODEL=claude-opus-5
```

**Example 2 — Local Ollama as an offline fallback:**

```env
ANTHROPIC_API_KEY=sk-ant-your-anthropic-key
AI_MAIN_MODEL=claude-sonnet-4-20250514

AI_FALLBACK_PROVIDER=openai-compatible
AI_FALLBACK_BASE_URL=http://localhost:11434/v1
AI_FALLBACK_API_KEY=ollama
AI_FALLBACK_MODEL=llama3.1
```

**Example 3 — Single provider (minimal, backward-compatible):**

```env
ANTHROPIC_API_KEY=sk-ant-your-anthropic-key
AI_MAIN_MODEL=claude-opus-5
```

### Subscription AI through a local CLI (`claude-cli`, `codex-cli`)

Run a role's AI calls through the Claude Code or Codex command-line tool you
are already signed in to, with **no API key**. This is explicit opt-in: a CLI is
never auto-detected, and no key or model is required for such a role.

```env
AI_MAIN_PROVIDER=claude-cli        # or codex-cli
# AI_MAIN_MODEL=sonnet             # optional; the CLI's own default otherwise
```

| Variable | Default | Description |
|----------|---------|-------------|
| `AI_<ROLE>_PROVIDER` | _(none)_ | `claude-cli` spawns `claude -p`; `codex-cli` spawns `codex exec --json` |
| `AI_<ROLE>_MODEL` | CLI default | Passed to the CLI as `--model` / `-m` |
| `CLAUDE_CLI_PATH` / `CODEX_CLI_PATH` | `claude` / `codex` | Binary to run when it is not on `PATH` |
| `CLAUDE_CODE_OAUTH_TOKEN` | _(none)_ | Long-lived subscription token (`claude setup-token`) forwarded to the `claude` child, for headless hosts and containers. Read through the secret chain; never logged or stored |
| `AI_CLI_TIMEOUT_MS` | `180000` | Wall-clock limit for one CLI process |
| `AI_CLI_MAX_CONCURRENCY` | `2` | Maximum CLI processes running at once |

How it behaves:

- Every call is one tool-less generation: `claude` runs with `--tools ""`, an
  empty `--strict-mcp-config` and `--no-session-persistence`; `codex` runs with
  a read-only sandbox, `--ephemeral`, `--ignore-user-config` and `--ignore-rules`.
  Prompts travel on stdin, never in argv or logs.
- Structured (object) answers: the schema goes to `--json-schema` (Claude) or
  `--output-schema` (Codex, when the schema is OpenAI-strict; otherwise it is
  put in the prompt). A reply that is not valid JSON for the schema is repaired
  with one retry.
- Usage is metered from the token counts the CLI reports (Claude's cache reads
  and writes count as input). Claude's reported cost is attached to the model
  result as `providerMetadata["claude-cli"].costUsd`.
- When a role selects a CLI, the AI resilience timeout is raised to
  `AI_CLI_TIMEOUT_MS` plus 10 s (read at startup). A missing binary, a logged-out
  CLI, an exhausted quota and a timeout are not retried.
- Failures are typed: `AI_UNAVAILABLE` (not installed, not logged in) or
  `AI_CALL_FAILED` (quota, timeout, crash), each with a fix hint such as
  `claude /login`, `claude setup-token` or `codex login`.
- `system doctor` lists each CLI found on `PATH` with its version and login
  state, and flags one that is installed but not selected.
- Claude Code authenticates with `ANTHROPIC_API_KEY` when it is set in the
  environment, in preference to the subscription; unset it for the server
  process if the subscription is what you want to use.

Docker: the default image does not bundle either CLI. Build the opt-in `ai-cli`
target (compose profile `ai`; `seed-ai` for the seed) and pass
`CLAUDE_CODE_OAUTH_TOKEN` as a secret file under `SECRETS_HOST_DIR` (see
[deployment](deployment.md#ai-through-a-cli-in-docker)).

### MCP sampling fallback

When no role has a provider key or CLI at startup, the server registers **MCP
sampling** as a zero-config fallback: the connected client's own model does the
completion. It serves only while the connected client declares the `sampling`
capability and the connection allows server-to-client requests (stdio and
stateful transports; not remote `POST /mcp`, nor a 2026-07-28 connection).
Otherwise `ai_generate`, `ai_plan` and `ai_analyze` are refused with
`AI_UNAVAILABLE`. As of 2026-12 Claude Code, Codex and omp clients do not
declare sampling, so with those clients configure a provider key or a CLI
provider. Sampling spend is metered and counts against the agent budget.
`system doctor` reports whether sampling is serving (`ai.sampling-active`) or
the client lacks it (`ai.sampling-unsupported`). A configured key or CLI always
wins over sampling.

### Gemini via Vertex AI (Google ADC)

Provider id `google-vertex` (set via `AI_<ROLE>_PROVIDER`, case-insensitive).
Authentication uses Google Application Default Credentials — there is no key in
this server's configuration.

| Variable | Default | Description |
|----------|---------|-------------|
| `GOOGLE_VERTEX_PROJECT` | _(unset)_ | GCP project; setting it enables Vertex |
| `GOOGLE_VERTEX_LOCATION` | `us-central1` | Vertex region |
| `GOOGLE_APPLICATION_CREDENTIALS` | _(unset)_ | Standard ADC service-account key path (alternatives: `gcloud auth application-default login`, or metadata server / workload identity) |

ADC is resolved lazily on the first request. **Precedence:** an explicit
`AI_<ROLE>_PROVIDER` wins; otherwise `gemini-*` models use `google-vertex` when
`GOOGLE_VERTEX_PROJECT` is set, else `google` (API key). If both are configured,
Vertex wins. Forcing `google-vertex` without a project logs a warning naming
`GOOGLE_VERTEX_PROJECT`/ADC and leaves the role's model unconfigured (no silent
fallback). Caveat: if `GOOGLE_VERTEX_API_KEY` is set in the environment, the SDK
uses Vertex express mode with that key instead of ADC. Usage is metered by the
same budget middleware as other providers. Anthropic, OpenAI and Perplexity
remain API-key only (no third-party OAuth).


No per-role variables are required — every role that has no `AI_<ROLE>_*`
overrides falls back to the global key and its model-prefix-detected provider.

### AI Task Generation Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `MAX_TASKS_PER_PRD` | `50` | Maximum tasks generated per PRD |
| `MAX_SUBTASK_DEPTH` | `3` | Maximum depth for subtask generation |
| `AUTO_EFFORT_ESTIMATION` | `true` | Automatically estimate effort |

### Enhanced Task Context Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `ENHANCED_TASK_GENERATION` | `true` | Enable enhanced task context |
| `AUTO_CREATE_TRACEABILITY` | `true` | Auto-create traceability links |
| `AUTO_GENERATE_USE_CASES` | `true` | Auto-generate use cases |
| `AUTO_CREATE_LIFECYCLE` | `true` | Create task lifecycle tracking |
| `ENHANCED_CONTEXT_LEVEL` | `standard` | Context depth: `minimal`, `standard`, `full` |
| `INCLUDE_BUSINESS_CONTEXT` | `false` | Include business context in tasks |
| `INCLUDE_TECHNICAL_CONTEXT` | `false` | Include technical context in tasks |
| `INCLUDE_IMPLEMENTATION_GUIDANCE` | `false` | Include implementation guidance |

### GitHub AI Integration

| Variable | Default | Description |
|----------|---------|-------------|
| `AUTO_CREATE_PROJECT_FIELDS` | `true` | Auto-create project fields |
| `AI_BATCH_SIZE` | `10` | Batch size for AI operations |
| `AI_SESSION_TOKEN_LIMIT` | `0` | Per-operation (correlation id) token budget for AI task generation; `0` = unlimited. When exhausted, optional AI steps fall back instead of erroring. Distinct from the per-agent budget |
| `AI_EMBEDDING_MODEL` | `text-embedding-3-small` | Embedding model for semantic duplicate detection |
| `AI_EMBEDDING_API_KEY` | _(falls back to `OPENAI_API_KEY`)_ | Embedding key; resolved through the secret chain (`SECRETS_DIR`). With no key, embedding-based features are unavailable |
| `AI_EMBEDDING_BASE_URL` | _(unset)_ | OpenAI-compatible endpoint for embeddings |
| `AGENT_AI_CONTEXT` | _(enabled)_ | Set to `false` to skip AI enrichment in `agent_work get_task_context` (latency/cost opt-out); the GitHub-derived context is always returned |

### Server Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `NODE_ENV` | `development` | Environment: `development`, `test`, `production` |
| `LOG_LEVEL` | `info` | Logging level: `debug`, `info`, `warn`, `error` |
| `LOG_FORMAT` | `text` | Log output format: `text` (human-readable) or `json` (structured JSON to stderr) |
| `GITHUB_REQUEST_TRACE` | _(unset)_ | Any non-empty value writes one `[gh-trace]` line per GitHub request to stderr (start time, latency, status, method and path or the start of the GraphQL document), to read off the round trips of a slow call. Leave it unset in production. |
| `GH_CLI_TOKEN_FALLBACK` | `true` | Allow the `gh auth token` credential fallback. Automatically off under `NODE_ENV=test`. |
| `GH_CLI_USER` | _(gh's active account)_ | Pin the gh account whose token is used (`gh auth token --user`). Honours `SECRETS_DIR`. |

`.env.example` lists every variable in this guide, in the same order, commented out with the code's default. Setting `SECRETS_DIR` makes a file `SECRETS_DIR/<NAME>` outrank `<NAME>` for every variable, not only secrets.

### Tool Exposure

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_TOOL_GROUPS` | `all` | Comma-separated list of **group names** to expose to MCP clients. Set to `all` to expose all <!-- count:tools -->21<!-- /count --> tools. Valid group names: `core`, `ai`, `agents`, `events`, `system`. |

> `MCP_TOOL_GROUPS` filters by **group name**, not by tool name. A tool name
> (e.g. `manage_issues`) exposes **nothing** — only the group names below match.

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_TOOL_PRESET` | `all` | Role preset: `worker`, `reviewer`, `orchestrator`, `pm`, `exec` or `all`. Lists only that role's tools in `tools/list` (stdio, and the default of `/mcp` when a session sends no `?preset=`). Combines with `MCP_TOOL_GROUPS` by intersection; `discover_tools` is always listed. An unknown value stops startup, naming the valid presets. See [Tool presets](TOOLS.md#tool-presets). |

**Available groups:**

| Group | Tools included |
|-------|---------------|
| `core` | `manage_project`, `manage_issues`, `manage_prs`, `manage_milestones`, `manage_sprints`, `manage_labels`, `manage_automation`, `manage_status_updates`, `manage_branches`, `manage_releases`, `manage_workflows`, `analytics` |
| `ai` | `ai_generate`, `ai_analyze`, `ai_plan` |
| `agents` | `agent_work`, `agent_manage` |
| `events` | `manage_events` |
| `system` | `system`, `discover_tools` |

`discover_tools` is always exposed regardless of this setting. Every other
tool — including the `system` tool — is filtered.

**Example profiles:**
```bash
# Full access (default)
MCP_TOOL_GROUPS=all

# Project management only
MCP_TOOL_GROUPS=core

# AI-powered planning
MCP_TOOL_GROUPS=core,ai

# Autonomous agents only
MCP_TOOL_GROUPS=agents

# Everything except agents
MCP_TOOL_GROUPS=core,ai,events
```

### Secrets

Any config/secret can be supplied via a mounted file instead of an environment
variable — the Docker secrets / Kubernetes mounted-secret convention.

| Variable | Default | Description |
|----------|---------|-------------|
| `SECRETS_DIR` | _(unset)_ | Directory of secret files named after each variable (e.g. `/run/secrets`). When set, a file `SECRETS_DIR/<NAME>` takes precedence over the `<NAME>` env var. Files are re-read on access, so rotating the mounted file is picked up. |

To integrate HashiCorp Vault or AWS Secrets Manager, implement `SecretProvider`
in `src/infrastructure/secrets/` and add it to the resolver chain.

### Events, Webhooks & HTTP Surfaces

The old `WEBHOOK_PORT`, `WEBHOOK_HOST` and `WEBHOOK_TRUSTED_PROXIES` are gone: the webhook route shares the HTTP listener and uses `HTTP_PORT`, `HTTP_HOST` and `HTTP_TRUSTED_PROXIES`. `SYNC_ENABLED`, `SYNC_TIMEOUT_MS`, `SYNC_INTERVAL_MS`, `SYNC_RESOURCES`, `MAX_CACHE_ENTRIES` and `AUTO_DEPENDENCY_DETECTION` (dependency validation always runs) are no longer read; `DEFAULT_COMPLEXITY_THRESHOLD` (it was never applied) is gone too. Remove them from your environment.

| Variable | Default | Description |
|----------|---------|-------------|
| `WEBHOOK_SECRET` | _(unset)_ | HMAC secret for GitHub webhook signature validation |
| `WEBHOOK_ALLOW_UNSIGNED` | `false` | **Security:** when no `WEBHOOK_SECRET` is set, webhooks are rejected (fail closed). Set `true` only in trusted dev to accept unsigned webhooks. |
| `HTTP_PORT` | `3001` | Port of the HTTP listener (`/webhooks`, `/events/*`, `/mcp`, `/a2a`, `/agui`, `/api/v1`, `/ui`, `/health`, OAuth metadata; see [deployment.md](deployment.md#http-surfaces)) |
| `HTTP_HOST` | `127.0.0.1` | Interface the HTTP server binds. Loopback by default; set `0.0.0.0` (or a specific interface) explicitly to accept external traffic — required inside containers that publish `HTTP_PORT`. |
| `HTTP_TRUSTED_PROXIES` | _(unset)_ | Comma-separated exact IPs of reverse proxies. `X-Forwarded-For` is used for rate-limit keying only when the socket peer is in this list; otherwise it is ignored and the socket address is used. |
| `EVENTS_AUTH_TOKEN` | _(unset)_ | Bearer token required on every `/events/*` route (SSE stream, subscribe/unsubscribe, replay, recent). Resolved via `getSecret()` (so `SECRETS_DIR` works) on each request. With no token the routes fail closed (HTTP 503). `/webhooks/github` (HMAC) and `/health` are unaffected. |
| `EVENTS_ALLOW_UNAUTHENTICATED` | `false` | **Security:** set `true` only in trusted dev to serve `/events/*` without a token; a warning is logged at startup. |
| `HTTP_TIMEOUT_MS` | `5000` | Time (ms) a client may take to send its request headers (slowloris guard); a whole request (headers + body) gets at least 30 s. It is not a handler or response deadline: a route may compute for longer without the connection being reset. |
| `HTTP_ALLOWED_ORIGINS` | `""` | Comma-separated list of exact allowed CORS origins. `*` is **refused at startup** when `EVENTS_AUTH_TOKEN` or `OAUTH_ISSUER` is set (wildcard + credentials); it is accepted, with a warning, only without inbound credentials (trusted dev). |
| `HTTP_RATE_LIMIT` | `100` | Max requests per client IP per window, across every HTTP route |
| `HTTP_RATE_WINDOW_MS` | `60000` | Rate-limit window (ms) |
| `SSE_ENABLED` | `true` | Enable server-sent events streaming |
| `MCP_HTTP_ENABLED` | `false` | Serve the MCP tools over stateless Streamable HTTP at `POST /mcp` on the HTTP listener (same tools, prompts, resources, policy and audit as stdio). Requires inbound auth (`EVENTS_AUTH_TOKEN` or `OAUTH_*`); a browser `Origin` must be on `HTTP_ALLOWED_ORIGINS` (an Origin equal to the request's `Host` is trusted only when that Host is loopback, `HTTP_HOST`, or the host of `A2A_PUBLIC_URL` / `OAUTH_RESOURCE_URL`). See [deployment.md](deployment.md#remote-mcp). |
| `AGUI_ENABLED` | `false` | Stream dashboard state to a UI at `POST /agui` as an [AG-UI](https://docs.ag-ui.com) event stream (snapshot, JSON Patch deltas, domain events). Requires inbound auth. Starts the HTTP server. See [features/ag-ui.md](features/ag-ui.md). |
| `AGUI_DEBOUNCE_MS` | `500` | Domain events arriving within this window share one state recomputation |
| `AGUI_REFRESH_MS` | `0` (events only) | While someone watches, also recompute this often (costs GitHub reads); `0` = only when events arrive |
| `AGUI_KEEPALIVE_MS` | `15000` | Keep-alive comment period on an idle AG-UI stream |
| `AGUI_MAX_QUEUE` | `100` | Events buffered for a slow viewer before it is resynchronized with a fresh snapshot |
| `A2A_ENABLED` | `false` | Serve the A2A v1 adapter on the HTTP listener: the public agent card at `GET /.well-known/agent-card.json` and the authenticated JSON-RPC endpoint `POST /a2a` over the task pool. Needs `A2A_PROJECT_ID` (startup error without it) and inbound auth. See [features/a2a.md](features/a2a.md). |
| `A2A_PROJECT_ID` | _(unset)_ | The GitHub Project (v2 node id, `PVT_...`) whose issue items are the A2A task pool. Required with `A2A_ENABLED`. |
| `A2A_TASK_LABEL` | `a2a` | Label put on every issue created through A2A `SendMessage`. |
| `A2A_PUBLIC_URL` | _(derived)_ | Public base URL published in the agent card (`<url>/a2a` is the JSON-RPC endpoint). Default `http://HTTP_HOST:HTTP_PORT` (`localhost` for a wildcard bind). Set it behind a reverse proxy. |
| `DASHBOARD_ENABLED` | `false` | Serve the read-only dashboard JSON API under `/api/v1` on the HTTP listener (and `/ui` when the UI is built). Requires inbound auth (`EVENTS_AUTH_TOKEN` or `OAUTH_*`); `projectId` defaults to `PROJECT_ID`. Turning it on starts the listener. See [features/dashboard-api.md](features/dashboard-api.md). |
| `EVENT_RETENTION_DAYS` | `7` | Days to retain stored events; enforced hourly while the server runs, not only at shutdown |
| `SHUTDOWN_DEADLINE_MS` | `10000` | Overall budget for a graceful shutdown (in-flight drain, HTTP close, cleanup). When it runs out the process exits with code 1; a second SIGINT/SIGTERM exits immediately |
| `INSIGHT_PUSH_INTERVAL_MS` | `300000` (5 min) when `PROJECT_ID` is set, else `0` (off) | Interval at which insights are recomputed and `insight.raised` / `insight.worsened` / `insight.resolved` events are published to the event stream; a persistent insight is not re-published until it worsens. `0` turns the push off |
| `INSIGHT_PUSH_MIN_SEVERITY` | `high` | Weakest severity the push announces (`low`, `medium`, `high`, `critical`). Weaker insights are not pushed (or announced as resolved) but stay listed by `insights.list`. An unknown value falls back to `high` |
| `HISTORY_DIGEST_INTERVAL_MS` | `3600000` (1 h) | Interval of the daily history recorder: it records today's project digest (counts, milestone forecasts, budgets, insights) on the registry branch, one line per UTC day; later ticks of the day write nothing. Runs only for `PROJECT_ID`. `0` turns it off |
| `PROJECT_ID` | _(unset)_ | The default GitHub Project (v2 node id, `PVT_...`). Every project-scoped action uses it when `projectId` is omitted (an explicit `projectId` wins; destructive actions such as `manage_project.delete` always need an explicit one); with neither, the call fails `PROJECT_REQUIRED`. It is also the project the insight push watches: when unset the push stays off and the server logs why |
| `MAX_EVENTS_IN_MEMORY` | `1000` | Max events held in memory |

### Inbound HTTP Authentication (`/events/*`)

The HTTP listener (`HTTP_PORT`, default `3001`) protects its event
endpoints with bearer authentication. With nothing configured (no
`EVENTS_AUTH_TOKEN`, no `OAUTH_*`, no `EVENTS_ALLOW_UNAUTHENTICATED=true`) these
endpoints fail closed with `503` ("API disabled: no inbound authentication is configured").

Protected: `GET /events/stream`, `POST /events/subscribe`,
`DELETE /events/subscribe/:id`, `GET /events/replay/:id`, `GET /events/recent`.
The token is accepted from the `Authorization: Bearer` header **only** — never
from the query string. `POST /webhooks/github` is unchanged (HMAC signature
only). CORS preflight stays open and `Authorization` is an allowed header.

`/health` returns only `{"status":"healthy"}` to anonymous callers; authenticated
callers receive full stats (anything scraping stats anonymously must now send a
bearer token).

Two modes; if both are configured, either is accepted.

**Shared bearer token**

| Variable | Description |
|----------|-------------|
| `EVENTS_AUTH_TOKEN` | Shared secret clients send as `Authorization: Bearer <token>` (read through `getSecret()` on every request, so rotation and `SECRETS_DIR` work; compared via SHA-256 + `timingSafeEqual`) |

**OAuth 2.1 resource server** (MCP authorization spec 2025-06-18; RFC 9728 / 6750 / 8707 / 8414)

| Variable | Description |
|----------|-------------|
| `OAUTH_ISSUER` | Authorization server issuer (`https`, or `http` on loopback only) |
| `OAUTH_AUDIENCE` | **Required with `OAUTH_ISSUER`.** Tokens minted for other audiences are rejected |
| `OAUTH_JWKS_URI` | Optional. Otherwise discovered from `<issuer>/.well-known/oauth-authorization-server`, then `/.well-known/openid-configuration`; the discovered issuer must match |
| `OAUTH_REQUIRED_SCOPES` | Space-separated scopes the token must carry (`scope` string or `scp` array) |
| `OAUTH_RESOURCE_URL` | Canonical resource URL for RFC 9728 metadata; defaults to `OAUTH_AUDIENCE` when that is a URL. Its host is also one the same-origin CORS shortcut answers to (with loopback, `HTTP_HOST` and `A2A_PUBLIC_URL`) |
| `DASHBOARD_WRITE_SCOPE` | Default `dashboard:write`. With OAuth, a dashboard write (insight ack, snooze, unsnooze) needs this scope on top of the read scopes; without it the API answers `403` `INSUFFICIENT_SCOPE` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="…"` and writes nothing. The shared `EVENTS_AUTH_TOKEN` keeps write access. Published in the resource metadata `scopes_supported` while the dashboard is enabled |

JWTs must use asymmetric algorithms (no `HS*`, no `none`), carry `exp`, and are
checked with 30 s clock tolerance. Invalid OAuth config (e.g. issuer without
audience) aborts boot.

A token must carry `exp` and `sub`; a JWT without `sub` is rejected `401`. `sub` is the caller's principal and the audit actor. With the dev opt-out `EVENTS_ALLOW_UNAUTHENTICATED=true`, a remote `/mcp` caller is the `anonymous` principal: it may act only as agents it registers itself and is subject to the per-principal budget and agent limit, never treated as the local stdio operator.

| Response | When |
|----------|------|
| `503` "API disabled: no inbound authentication is configured" | No authenticator configured and `EVENTS_ALLOW_UNAUTHENTICATED` not set |
| `401` + `WWW-Authenticate: Bearer realm="github-project-manager-events"` | No/invalid credentials while an authenticator is configured (`error="invalid_token"` and `resource_metadata` added when relevant) |
| `403` `insufficient_scope` | Token lacks required scopes (named in the response) |
| `400` `invalid_request` | Malformed `Bearer` header |
| `503` | JWKS/discovery unreachable (retried on the next request) |

`GET /.well-known/oauth-protected-resource[/<resource path>]` serves RFC 9728
metadata (public; only when a resource URL is known). SSE streams end at the
token's `exp` with a final `event: auth_expired` (`{"reason":"token_expired"}`).
Logs record reason codes only (`[SECURITY] unauthorized_access`), never tokens.

**Behind a reverse proxy.** The per-IP rate limit that throttles bearer-token
guessing is keyed on the socket peer address. Behind a load balancer every
request would then share the proxy's address, so list the proxy's exact IP(s) in
`HTTP_TRUSTED_PROXIES`: `X-Forwarded-For` is honored only when the socket peer
is in that list; otherwise it is ignored.

`HTTP_ALLOWED_ORIGINS=*` is rejected at startup while `EVENTS_AUTH_TOKEN` or
`OAUTH_ISSUER` is configured; list exact origins instead.
`EVENTS_ALLOW_UNAUTHENTICATED=true` (trusted dev only; logs a startup warning) is
ignored when any credentials are configured.

### Audit, Telemetry and Rate Limiting

| Variable | Default | Description |
|----------|---------|-------------|
| `AUDIT_LOG_ENABLED` | `true` | Write a JSONL record of every mutating tool call (actor = agent id, token login or `token`); set `false` to turn it off |
| `MCP_READ_ONLY` | `false` | Refuse every write and destructive action (reads still work), including A2A `SendMessage`/`CancelTask`; a refused call returns a `PolicyDenied` error naming the policy |
| `MCP_DENY_ACTIONS` | _(empty)_ | Comma-separated `tool.action` or `tool.*` entries refused regardless of effect, e.g. `manage_milestones.delete,manage_releases.*`; A2A writes are `a2a.send_message` / `a2a.cancel_task` (or `a2a.*`). Every entry is checked at startup: one naming an unknown tool or action stops the server with an error naming the entry |
| `REMOTE_ORCHESTRATOR_PRINCIPALS` | _(empty)_ | Comma-separated principals (the authenticated `sub` of a remote `/mcp` caller) allowed to act as **any** agent. A caller authenticated by the shared secret (`EVENTS_AUTH_TOKEN`) has the fixed principal `shared-token`: it is not an orchestrator unless `shared-token` is listed here, so it may act only as agents it registered itself. Every other remote caller may act only as agents it registered itself (the agent record stores its `ownerPrincipal`); acting as another principal's agent, or as an agent registered over stdio, is refused `PolicyDenied`. stdio is unchanged. Audit records carry both `principal` and the agent id (`actor`) |
| `AGENT_REGISTER_BUDGET_CAP_TOKENS` | `500000` | Most tokens a remote caller that is not an orchestrator may grant a **new** agent identity with `agent_work register budgetTokens` (larger requests are capped to it). `budgetTokens` never applies to an identity that already has a record: `register` resumes it with its budget and spend, and a deregistered identity gets its remembered spend back. `agent_manage set_budget` is for orchestrator principals (`REMOTE_ORCHESTRATOR_PRINCIPALS`) and stdio only |
| `PRINCIPAL_BUDGET_TOKENS` | `4 ×` `AGENT_REGISTER_BUDGET_CAP_TOKENS` (`2000000`) | Aggregate token ceiling of one remote principal across **all** agents it owns, deregistered ones included (their remembered spend counts until their budget period resets). An AI-spending call whose principal's spend in the current budget period plus the call's reservation would exceed it is refused `PRINCIPAL_BUDGET_EXHAUSTED`, even when the calling agent has budget left; only the operator can raise it (edit this variable and restart), `agent_manage set_budget` does not. Orchestrator principals (`REMOTE_ORCHESTRATOR_PRINCIPALS`) and stdio are exempt. In-flight reservations are held per process: across replicas the ceiling can be overshot by at most the calls in flight at once (`20000` tokens each) |
| `PRINCIPAL_MAX_AGENTS` | `10` | Most live (registered, not deregistered) agents one remote principal may own. `agent_work register` of a **new** identity beyond it is refused `PRINCIPAL_AGENT_LIMIT` (next: `agent_manage deregister` one it no longer needs, or resume an existing identity); resuming an existing identity is always allowed. Counted on the fresh registry inside the commit, so concurrent registrations cannot both take the last slot. Orchestrator principals and stdio are exempt |
| `AUDIT_LOG_PATH` | `.mcp-audit/mutations.jsonl` | Audit log file path |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | _(unset)_ | OTLP endpoint for trace export; export is active only when set |
| `OTEL_SERVICE_NAME` | `mcp-github-project-manager` | Service name reported to OpenTelemetry |
| `RATE_LIMIT_FLOOR` | `100` | Remaining GitHub GraphQL points below which callers back off |

**Where decision state lives.** State that decides what an agent may do is on GitHub, not in the process: unpaid budget debits are in `unpaid-debits.json` on the `agent-registry` branch (sha compare-and-swap), so a restart or another replica still refuses `checkout_task` with `DEBITS_UNSETTLED` until they are paid; estimate-vs-actual effort (`complete_task actualPoints`) is in `calibration/estimates.json` on the same branch (the newest 500 records per project), so planning stays calibrated across restarts and replicas; an `idempotencyKey` on `manage_issues` `create` is stamped as a hidden marker in the created issue body and looked up before creating, so a retry after a restart finds the existing issue (the in-memory key store is only a cache). The **audit log** (`AUDIT_LOG_PATH`) and the **event history** (`CACHE_DIRECTORY`) are per-instance files: run a single writer per deployment, or ship them to your log store; two replicas keep two separate histories.

### Team process policy

Not an environment variable: the stale-agent threshold (`stale.defaultMinutes`, `stale.perRole`) and the work-loop gates (`workLoop.requireReview`, `workLoop.requireLinkedPr`) live in `ops/policy.json` on the `agent-registry` branch. Read it with `system.policy`, change it with `system.update_policy` ([ADR-021](adr/021-team-process-policy-on-the-registry-branch.md)). Defaults: 30 minutes, review required, linked PR required. Operator security (`MCP_READ_ONLY`, `MCP_DENY_ACTIONS`) stays environment-only.

Insight thresholds are team policy too: `insights.thresholds` overrides any subset of the detector constants (for example `stalledItemDays`, `prdUnplannedDays`, `unownedReadyMaxAgeDays`, `reviewQueueHours`; days, hours or minutes as the key name says, fractions in 0-1). `system.update_policy` merges per key (`null` restores a key's default); an unknown key or an out-of-bound value is refused with `POLICY_INVALID`. `system.policy` and `GET /api/v1/policy` return `team.insightThresholds` with the effective values and the overridden keys.

### Cache

| Variable | Default | Description |
|----------|---------|-------------|
| `CACHE_DIRECTORY` | `.mcp-cache` | Directory for the event store (`<dir>/events`) |

### Agent Orchestration

The **auto-reclaim scheduler** is the server-side self-healing loop: it periodically
sweeps the agent registry, returns tasks held by agents whose heartbeat has gone stale
(crashed/disconnected harnesses) to the unclaimed pool, marks those agents `offline`, and
posts an audit comment on each reclaimed issue. One crash no longer blocks a task forever.

| Variable | Default | Description |
|----------|---------|-------------|
| `AGENT_RECLAIM_ENABLED` | `true` | Master switch for the auto-reclaim scheduler |
| `AGENT_RECLAIM_INTERVAL_MS` | `300000` (5 min) | How often the reclaim sweep runs. `0` disables the loop. |
| `COPILOT_AGENT_ENABLED` | `false` | Enables `agent_manage` `delegate_to_copilot` / `copilot_status` (GitHub Copilot coding agent as an external worker; needs a Copilot plan and a user token — see [Copilot worker](features/copilot-worker.md)). When off, both actions refuse with `COPILOT_DISABLED` |

> **Note:** the sweep itself is read-only — a repository that has no agent registry (no
> `agent-registry` branch and no legacy registry issue) is skipped, so the sweep never
> creates the branch. The registry is created by the first `register_agent` /
> `list_agents` call (its documented bootstrap mechanism). Set
> `AGENT_RECLAIM_ENABLED=false` if you never use the agent layer.
>
> **Registry storage:** the registry is the file `registry.json` on the orphan branch
> `agent-registry`, written through the GitHub Contents API with sha compare-and-swap.
> The token therefore needs **`contents: write`** (fine-grained: Repository permissions →
> Contents: Read and write; classic: `repo`), and no branch ruleset or protection may block
> writes to `agent-registry`. The repository must have at least one commit. On first use
> an existing legacy "Agent Registry" issue is migrated into the branch and its body is
> replaced with a pointer.

The remaining agent constants are compile-time (defined in
`src/domain/agent-orchestration-types.ts`) and can be overridden by forking the source:

| Constant | Default | Description |
|----------|---------|-------------|
| `DEFAULT_HEARTBEAT_TIMEOUT_MINUTES` | `30` | Minutes before an agent is considered stale (no heartbeat) |
| `DEFAULT_AGENT_BUDGET_TOKENS` | `500,000` | Default token budget per agent |
| `AGENT_REGISTRY_BRANCH` | `agent-registry` | Orphan branch that holds the agent registry file (`registry.json`) |
| `AGENT_REGISTRY_FILE` | `registry.json` | Path of the registry file on that branch |
| `AGENT_REGISTRY_LABEL` | `agent-registry` | Label of the legacy registry issue; used only to find an old registry to migrate |

Agent orchestration custom fields (`agent_claimed_by`, `agent_claimed_at`, `agent_started_at`,
`agent_status`, `agent_work_branch`, `agent_pr_number`) are auto-provisioned in your GitHub Project by
`ProjectFieldSetup` when `AUTO_CREATE_PROJECT_FIELDS=true` (the default), or on demand via
the `agent_manage/setup_fields` action.
They use the field types GitHub's `ProjectV2CustomFieldType` accepts: `text`
(`agent_claimed_by`, `agent_claimed_at`, `agent_started_at`, `agent_work_branch`), `single_select`
(`agent_status`) and `number` (`agent_pr_number`).

---

## Configuration Methods

### Method 1: Environment Variables (Recommended)

Set environment variables directly in your shell:

```bash
export GITHUB_TOKEN="ghp_xxxxxxxxxxxxxxxxxxxx"
export GITHUB_OWNER="your-username"
export GITHUB_REPO="your-repository"
export ANTHROPIC_API_KEY="sk-ant-xxxx"

mcp-github-project-manager
```

### Method 2: .env File (Local Development)

Create a `.env` file in your project root:

```env
# GitHub Configuration (GITHUB_OWNER/GITHUB_REPO required; GITHUB_TOKEN is one of several credential options)
GITHUB_TOKEN=ghp_xxxxxxxxxxxxxxxxxxxx
GITHUB_OWNER=your-username
GITHUB_REPO=your-repository

# AI Provider Configuration (At least one required for AI features)
ANTHROPIC_API_KEY=sk-ant-xxxx
OPENAI_API_KEY=sk-xxxx
GOOGLE_API_KEY=xxxx
PERPLEXITY_API_KEY=pplx-xxxx

# AI Model Configuration (Optional)
# AI_MAIN_MODEL=claude-sonnet-4-20250514
# AI_FALLBACK_MODEL=gpt-4o-mini

# Server Configuration (Optional)
NODE_ENV=development
LOG_LEVEL=info
```

**Important:** Add `.env` to your `.gitignore` file to avoid committing secrets.

### Method 3: Command-Line Arguments

Pass configuration via command line:

```bash
mcp-github-project-manager \
  --token ghp_xxxxxxxxxxxxxxxxxxxx \
  --owner your-username \
  --repo your-repository \
  --verbose
```

| Argument | Short | Description |
|----------|-------|-------------|
| `--token <token>` | `-t` | GitHub personal access token |
| `--owner <owner>` | `-o` | GitHub repository owner |
| `--repo <repo>` | `-r` | GitHub repository name |
| `--env-file <path>` | `-e` | Path to .env file |
| `--verbose` | `-v` | Enable verbose logging |
| `--help` | `-h` | Display help information |
| `--version` | | Display version information |

---

## MCP Client Configuration Examples

### Claude Desktop

Add to your Claude Desktop configuration file:

**macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
**Windows:** `%APPDATA%\Claude\claude_desktop_config.json`
**Linux:** `~/.config/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "github-project-manager": {
      "command": "npx",
      "args": ["-y", "mcp-github-project-manager"],
      "env": {
        "GITHUB_TOKEN": "ghp_xxxxxxxxxxxxxxxxxxxx",
        "GITHUB_OWNER": "your-username",
        "GITHUB_REPO": "your-repository",
        "ANTHROPIC_API_KEY": "sk-ant-xxxx",
        "OPENAI_API_KEY": "sk-xxxx"
      }
    }
  }
}
```

### Claude Code CLI

```bash
claude mcp add github-project-manager -- pnpm dlx mcp-github-project-manager
```

Then set environment variables in your shell or use a `.env` file.

### Cursor

Add to your Cursor MCP configuration:

**Location:** Settings > MCP > Edit Config

```json
{
  "mcpServers": {
    "github-project-manager": {
      "command": "npx",
      "args": ["-y", "mcp-github-project-manager"],
      "env": {
        "GITHUB_TOKEN": "ghp_xxxxxxxxxxxxxxxxxxxx",
        "GITHUB_OWNER": "your-username",
        "GITHUB_REPO": "your-repository"
      }
    }
  }
}
```

See [Cursor MCP docs](https://docs.cursor.com/context/model-context-protocol) for more information.

### VS Code

Add to your VS Code MCP configuration:

**Location:** Settings > Extensions > MCP > Edit Settings JSON

```json
{
  "servers": {
    "github-project-manager": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "mcp-github-project-manager"],
      "env": {
        "GITHUB_TOKEN": "ghp_xxxxxxxxxxxxxxxxxxxx",
        "GITHUB_OWNER": "your-username",
        "GITHUB_REPO": "your-repository"
      }
    }
  }
}
```

See [VS Code MCP docs](https://code.visualstudio.com/docs/copilot/chat/mcp-servers) for more information.

### Windsurf

Add to your Windsurf MCP configuration:

```json
{
  "mcpServers": {
    "github-project-manager": {
      "command": "npx",
      "args": ["-y", "mcp-github-project-manager"],
      "env": {
        "GITHUB_TOKEN": "ghp_xxxxxxxxxxxxxxxxxxxx",
        "GITHUB_OWNER": "your-username",
        "GITHUB_REPO": "your-repository"
      }
    }
  }
}
```

See [Windsurf MCP docs](https://docs.windsurf.com/windsurf/mcp) for more information.

### Roocode

Add to your Roocode MCP configuration:

```json
{
  "mcpServers": {
    "github-project-manager": {
      "command": "npx",
      "args": ["-y", "mcp-github-project-manager"],
      "env": {
        "GITHUB_TOKEN": "ghp_xxxxxxxxxxxxxxxxxxxx",
        "GITHUB_OWNER": "your-username",
        "GITHUB_REPO": "your-repository"
      }
    }
  }
}
```

---

## Docker Configuration

### Using docker run

```bash
docker run -it \
  -e GITHUB_TOKEN=ghp_xxxxxxxxxxxxxxxxxxxx \
  -e GITHUB_OWNER=your-username \
  -e GITHUB_REPO=your-repository \
  -e ANTHROPIC_API_KEY=sk-ant-xxxx \
  mcp-github-project-manager
```

### Using Docker Compose

The repository ships a `docker-compose.yml` at the root. It builds the image,
passes the required GitHub variables through from your shell environment, and
mounts a named volume for the cache:

```yaml
services:
  mcp-server:
    build: .
    container_name: mcp-github-pm
    restart: unless-stopped
    environment:
      - GITHUB_TOKEN=${GITHUB_TOKEN}
      - GITHUB_OWNER=${GITHUB_OWNER}
      - GITHUB_REPO=${GITHUB_REPO}
      - ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY:-}
      - AI_MAIN_MODEL=${AI_MAIN_MODEL:-}
      - HTTP_PORT=${HTTP_PORT:-3000}
      - HTTP_HOST=${HTTP_HOST:-0.0.0.0}
      - EVENTS_AUTH_TOKEN=${EVENTS_AUTH_TOKEN:-}
      - LOG_FORMAT=${LOG_FORMAT:-json}
      - LOG_LEVEL=${LOG_LEVEL:-info}
    ports:
      - "${HTTP_PORT:-3000}:${HTTP_PORT:-3000}"
    volumes:
      - mcp-cache:/app/cache
    # stdio transport — MCP clients connect via docker attach or exec
    stdin_open: true
    tty: false

volumes:
  mcp-cache:
    driver: local
```

Then run:

```bash
docker compose up
```

### Environment File with Docker

Create a `.env.docker` file:

```env
GITHUB_TOKEN=ghp_xxxxxxxxxxxxxxxxxxxx
GITHUB_OWNER=your-username
GITHUB_REPO=your-repository
ANTHROPIC_API_KEY=sk-ant-xxxx
```

Run with:

```bash
docker run -it --env-file .env.docker mcp-github-project-manager
```

---

## Security Best Practices

### Token Security

1. **Never commit tokens to version control**
   - Add `.env` to `.gitignore`
   - Use environment variables in CI/CD

2. **Use granular token scopes**
   - Only enable scopes you need
   - Use fine-grained tokens when possible

3. **Rotate tokens periodically**
   - Set reminders to regenerate tokens
   - Revoke old tokens promptly

4. **Use different tokens for different environments**
   - Development: limited scope token
   - Production: full scope token with restricted IP

### API Key Security

1. **Store API keys securely**
   - Use secrets managers (AWS Secrets Manager, HashiCorp Vault)
   - Never log API keys

2. **Monitor API usage**
   - Set up billing alerts
   - Review usage patterns for anomalies

3. **Use least privilege**
   - Only configure providers you actually use
   - Remove unused API keys

### Production Deployment

1. **Use secure environment injection**
   ```bash
   # Kubernetes secrets
   kubectl create secret generic mcp-secrets \
     --from-literal=GITHUB_TOKEN=ghp_xxxx \
     --from-literal=ANTHROPIC_API_KEY=sk-ant-xxxx
   ```

2. **Enable audit logging**
   ```env
   LOG_LEVEL=info
   NODE_ENV=production
   ```

3. **Restrict network access**
   - Use firewalls to limit outbound connections
   - Only allow connections to required APIs

---

## Configuration Validation

The server validates configuration on startup. Common validation errors:

| Error | Cause | Solution |
|-------|-------|----------|
| `No GitHub credentials found` | None of the six credential-chain methods resolved | Set `GITHUB_TOKEN`, run `mcp-github-project-manager auth login`, log in with `gh`, or configure a GitHub App |
| `Invalid GitHub token format` | Malformed token | Check token starts with `ghp_`, `gho_`, or `github_pat_` |
| `GITHUB_OWNER is required` | Owner not set | Set GITHUB_OWNER |
| `GITHUB_REPO is required` | Repo not set | Set GITHUB_REPO |
| `No AI provider configured` | No API keys | Set at least one AI provider key |

### Testing Configuration

Verify your configuration by running:

```bash
# Test that the server starts
mcp-github-project-manager --verbose

# Check environment variables
env | grep -E "GITHUB_|ANTHROPIC_|OPENAI_|AI_"
```

---

## Configuration Reference

### Complete Example .env File

```env
# ===========================
# Required: Repository (+ optional token)
# ===========================
# GITHUB_TOKEN is optional — see "GitHub Credential Chain" (App, OAuth `auth login`, gh CLI also work)
# GITHUB_TOKEN=ghp_xxxxxxxxxxxxxxxxxxxx
GITHUB_OWNER=your-username
GITHUB_REPO=your-repository

# ===========================
# GitHub App auth (optional) — all three, or none
# ===========================
# GITHUB_APP_ID=
# GITHUB_APP_PRIVATE_KEY=
# GITHUB_APP_INSTALLATION_ID=

# ===========================
# AI Provider Configuration
# At least one is required for AI features
# ===========================
ANTHROPIC_API_KEY=sk-ant-xxxx
OPENAI_API_KEY=sk-xxxx
GOOGLE_API_KEY=xxxx
PERPLEXITY_API_KEY=pplx-xxxx

# ===========================
# AI Model Configuration
# No defaults — configure the models you want to use
# ===========================
# AI_MAIN_MODEL=your-main-model
# AI_RESEARCH_MODEL=your-research-model
# AI_FALLBACK_MODEL=your-fallback-model
# AI_PRD_MODEL=your-prd-model

# ===========================
# Per-role AI provider overrides (optional)
# ===========================
# AI_MAIN_PROVIDER=openai-compatible
# AI_MAIN_BASE_URL=https://openrouter.ai/api/v1
# AI_MAIN_API_KEY=sk-or-v1-...
# AI_MAIN_MODEL=deepseek/deepseek-chat

# ===========================
# AI Task Generation
# ===========================
MAX_TASKS_PER_PRD=50
MAX_SUBTASK_DEPTH=3
AUTO_EFFORT_ESTIMATION=true

# ===========================
# Enhanced Task Context
# ===========================
ENHANCED_TASK_GENERATION=true
AUTO_CREATE_TRACEABILITY=true
AUTO_GENERATE_USE_CASES=true
AUTO_CREATE_LIFECYCLE=true
ENHANCED_CONTEXT_LEVEL=standard
INCLUDE_BUSINESS_CONTEXT=false
INCLUDE_TECHNICAL_CONTEXT=false
INCLUDE_IMPLEMENTATION_GUIDANCE=false

# ===========================
# GitHub AI Integration
# ===========================
AUTO_CREATE_PROJECT_FIELDS=true
AI_BATCH_SIZE=10

# ===========================
# Agent Orchestration (auto-reclaim scheduler)
# ===========================
AGENT_RECLAIM_ENABLED=true
AGENT_RECLAIM_INTERVAL_MS=300000

# ===========================
# Server Configuration
# ===========================
NODE_ENV=development
LOG_LEVEL=info
LOG_FORMAT=text
# GH_CLI_TOKEN_FALLBACK=true

# ===========================
# Secrets / Webhooks / Cache
# ===========================
# SECRETS_DIR=/run/secrets
# WEBHOOK_SECRET=your_webhook_secret
# WEBHOOK_ALLOW_UNSIGNED=false
# HTTP_PORT=3001
# HTTP_HOST=127.0.0.1          # set 0.0.0.0 to expose externally
# HTTP_TRUSTED_PROXIES=        # comma-separated proxy IPs whose X-Forwarded-For is trusted
# EVENTS_AUTH_TOKEN=change_me     # bearer token for /events/*; unset => 503 (fail closed)
# EVENTS_ALLOW_UNAUTHENTICATED=false
# AUDIT_LOG_ENABLED=true
# MCP_READ_ONLY=false
# MCP_DENY_ACTIONS=
# AUDIT_LOG_PATH=.mcp-audit/mutations.jsonl
# OTEL_EXPORTER_OTLP_ENDPOINT=
# OTEL_SERVICE_NAME=mcp-github-project-manager
# RATE_LIMIT_FLOOR=100
# SSE_ENABLED=true
# CACHE_DIRECTORY=.mcp-cache
# SHUTDOWN_DEADLINE_MS=10000
# PROJECT_ID=PVT_xxxx
# INSIGHT_PUSH_INTERVAL_MS=300000      # default 5 min when PROJECT_ID is set; 0 = off
# INSIGHT_PUSH_MIN_SEVERITY=high
# HISTORY_DIGEST_INTERVAL_MS=3600000
# AGENT_REGISTER_BUDGET_CAP_TOKENS=500000
# PRINCIPAL_BUDGET_TOKENS=2000000
# PRINCIPAL_MAX_AGENTS=10

# ===========================
# Tool Exposure
# ===========================
# Comma-separated list of compound tool GROUP names to expose (default: all).
# These are group names, not tool names — a tool name here exposes nothing.
# Available groups: core, ai, agents, events, system
MCP_TOOL_GROUPS=all

# Role preset: worker | reviewer | orchestrator | pm | exec | all (default).
# Lists only that role's tools (~39 KB for worker instead of ~166 KB for all).
MCP_TOOL_PRESET=all
```

---

## See Also

- [Troubleshooting Guide](TROUBLESHOOTING.md) - Common issues and solutions
- [Tool Reference](TOOLS.md) - <!-- count:tools -->21<!-- /count --> compound tools (<!-- count:actions -->210<!-- /count --> actions) documented
- [API Reference](API.md) - Service and infrastructure APIs
- [User Guide](user-guide.md) - Getting started guide
- [Deployment Guide](deployment.md) - Docker and client installation
