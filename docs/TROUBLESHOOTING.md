# Troubleshooting Guide

This guide helps you diagnose and resolve common issues with the MCP GitHub Project Manager.

## Quick Diagnosis

### Check Server Status

```bash
# Test if the server starts successfully
mcp-github-project-manager --verbose

# Check environment variables are set
env | grep -E "GITHUB_|ANTHROPIC_|OPENAI_"
```

### Enable Debug Logging

```bash
# Set debug logging
export LOG_LEVEL=debug

# Or in your .env file
LOG_LEVEL=debug

# Then restart the server
mcp-github-project-manager
```

### Verify Configuration

```bash
# Check required variables
echo "GITHUB_TOKEN: ${GITHUB_TOKEN:0:10}..."
echo "GITHUB_OWNER: $GITHUB_OWNER"
echo "GITHUB_REPO: $GITHUB_REPO"
```

### Which Token Is Actually Being Used?

GitHub credentials are resolved through a chain, per tool call — first hit wins:

1. GitHub App installation (`GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY` + `GITHUB_APP_INSTALLATION_ID`)
2. `--token` CLI flag
3. `$SECRETS_DIR/GITHUB_TOKEN` file (when `SECRETS_DIR` is set)
4. `GITHUB_TOKEN` environment variable
5. Stored OAuth token from `mcp-github-project-manager auth login` (check with `auth status`)
6. `gh auth token` — a working `gh` CLI login means no configuration is needed

If the server authenticates with a credential you did not expect, check the
higher tiers (App config, a `$SECRETS_DIR/GITHUB_TOKEN` file) and verify with
`--verbose` (`auth: <mode> (<source>)`). Disable the `gh` fallback with
`GH_CLI_TOKEN_FALLBACK=false`.

A **GitHub App** configuration outranks all of the above: when `GITHUB_APP_ID`,
`GITHUB_APP_PRIVATE_KEY` and `GITHUB_APP_INSTALLATION_ID` are all set, the server
authenticates as the App installation and does not use a PAT. If only some of the
three are set, the server silently falls through to the next credential tier — set all three or
none. Credentials are resolved in one place, `resolveGitHubAuth()`.

---

## Common Issues

### Authentication Errors

#### "Bad credentials"

**Symptoms:**
- Server returns 401 error
- "Bad credentials" message in logs

**Causes:**
- Token is invalid, expired, or revoked
- Token was copied incorrectly (extra spaces/newlines)

**Solutions:**

1. **Verify token format:**
   ```bash
   # Token should start with ghp_, gho_, or github_pat_
   echo $GITHUB_TOKEN | head -c 10
   ```

2. **Regenerate token:**
   - Go to GitHub Settings > Developer settings > Personal access tokens
   - Delete the old token
   - Generate a new token with required scopes
   - Update your configuration

3. **Check for copy errors:**
   ```bash
   # Remove any whitespace
   export GITHUB_TOKEN=$(echo "$GITHUB_TOKEN" | tr -d '[:space:]')
   ```

---

#### "Resource not accessible by integration"

**Symptoms:**
- 403 Forbidden error
- "Resource not accessible" message

**Causes:**
- Token lacks required scopes
- Token doesn't have access to the repository
- Using fine-grained token without proper permissions

**Solutions:**

1. **Check token scopes:**
   Required scopes:
   - `repo` (Full repository access)
   - `project` (Project board access)
   - `write:org` (For organization projects)

2. **Verify repository access:**
   ```bash
   # Test with curl
   curl -H "Authorization: Bearer $GITHUB_TOKEN" \
     https://api.github.com/repos/$GITHUB_OWNER/$GITHUB_REPO
   ```

3. **For fine-grained tokens:**
   Ensure these permissions are enabled:
   - Repository: Read and write
   - Projects: Read and write
   - Issues: Read and write

---

#### "Not Found" (404)

**Symptoms:**
- 404 error when accessing resources
- "Not found" message

**Causes:**
- Wrong owner or repository name
- Private repository without access
- Resource doesn't exist

**Solutions:**

1. **Verify owner and repo:**
   ```bash
   # Check values
   echo "Owner: $GITHUB_OWNER, Repo: $GITHUB_REPO"

   # Test API access
   curl -H "Authorization: Bearer $GITHUB_TOKEN" \
     "https://api.github.com/repos/$GITHUB_OWNER/$GITHUB_REPO"
   ```

2. **Check repository visibility:**
   - For private repos, ensure token has `repo` scope
   - For organization repos, ensure you're a member

3. **Verify resource exists:**
   - Check the project/issue/milestone exists in GitHub UI

---

### Connection Issues

#### "ECONNREFUSED"

**Symptoms:**
- Connection refused error
- Server doesn't respond

**Causes:**
- Server not running
- Firewall blocking connection
- Wrong port/host

**Solutions:**

1. **Verify server is running:**
   ```bash
   # Start the server
   mcp-github-project-manager
   ```

2. **Check network connectivity:**
   ```bash
   # Test GitHub API
   curl https://api.github.com
   ```

3. **Check firewall settings:**
   - Ensure outbound HTTPS (443) is allowed
   - Allow connections to api.github.com

---

#### "Timeout" errors

**Symptoms:**
- Operations take too long
- Timeout error messages

**Causes:**
- Slow network connection
- GitHub API is slow or down
- Large response sizes

**Solutions:**

1. **Check GitHub status:**
   Visit [GitHub Status](https://www.githubstatus.com/)

2. **Reduce request scope:**
   - Use pagination for large lists
   - Filter results where possible

3. **Check network:**
   ```bash
   # Test latency
   ping api.github.com
   ```

---

#### Server doesn't start

**Symptoms:**
- No output when starting server
- Module not found errors

**Causes:**
- Package not built
- Node.js version incompatible
- Dependencies not installed

**Solutions:**

1. **If installed from npm:**
   ```bash
   # Reinstall the package
   npm install -g mcp-github-project-manager --force
   ```

2. **If running from source:**
   ```bash
   # Rebuild
   npm install
   npm run build
   ```

3. **Check Node.js version:**
   ```bash
   # Requires Node.js 22.15+ (26 is the supported target)
   node --version
   ```

---

### MCP Client Issues

#### Claude Desktop: Server not appearing

**Symptoms:**
- MCP server not listed in Claude
- Tools not available

**Solutions:**

1. **Verify config file location:**
   - macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
   - Windows: `%APPDATA%\Claude\claude_desktop_config.json`
   - Linux: `~/.config/Claude/claude_desktop_config.json`

2. **Validate JSON syntax:**
   ```bash
   # Check for JSON errors
   cat ~/Library/Application\ Support/Claude/claude_desktop_config.json | jq .
   ```

3. **Restart Claude Desktop:**
   - Quit completely (not just close window)
   - Reopen Claude Desktop

4. **Check logs:**
   - View Claude Desktop logs for connection errors

---

#### Cursor: Connection failed

**Symptoms:**
- "Connection failed" in Cursor
- MCP tools not working

**Solutions:**

1. **Verify the package can run:**
   ```bash
   npx -y mcp-github-project-manager --help
   ```

2. **Try with bunx:**
   ```json
   {
     "mcpServers": {
       "github-project-manager": {
         "command": "bunx",
         "args": ["-y", "mcp-github-project-manager"]
       }
     }
   }
   ```

3. **Check Cursor MCP settings:**
   - Settings > MCP > Verify configuration

---

#### VS Code: Extension not connecting

**Symptoms:**
- MCP extension shows disconnected
- Tools not available

**Solutions:**

1. **Verify MCP extension is installed:**
   - Check Extensions panel for MCP extension

2. **Check configuration format:**
   ```json
   {
     "servers": {
       "github-project-manager": {
         "type": "stdio",
         "command": "npx",
         "args": ["-y", "mcp-github-project-manager"]
       }
     }
   }
   ```

3. **Check VS Code output:**
   - View > Output > Select "MCP" from dropdown

---

#### Windows-Specific Issues

**Symptoms:**
- Server fails to start on Windows
- Command not found errors

**Solutions:**

Use `cmd` wrapper in MCP config:

```json
{
  "mcpServers": {
    "github-project-manager": {
      "command": "cmd",
      "args": [
        "/c",
        "npx",
        "-y",
        "mcp-github-project-manager"
      ],
      "env": {
        "GITHUB_TOKEN": "your_token"
      }
    }
  }
}
```

---

### AI Feature Issues

#### "AI provider not configured"

**Symptoms:**
- AI tools return configuration error
- PRD generation fails

**Causes:**
- No AI API key set
- Invalid API key format

**Solutions:**

1. **Set at least one API key:**
   ```bash
   export ANTHROPIC_API_KEY=sk-ant-xxxx
   # Or
   export OPENAI_API_KEY=sk-xxxx
   ```

2. **Verify key format:**
   - Anthropic: starts with `sk-ant-`
   - OpenAI: starts with `sk-`
   - Google: alphanumeric string
   - Perplexity: starts with `pplx-`

---

#### "Rate limited"

**Symptoms:**
- 429 error responses
- "Rate limit exceeded" message

**Causes:**
- Too many requests in short time
- API quota exceeded

**Solutions:**

1. **Wait and retry:**
   - GitHub: wait 1 minute
   - AI providers: check your plan limits

2. **Reduce request frequency:**
   - Add delays between batch operations
   - Use smaller batch sizes

3. **Check API usage:**
   - GitHub: `curl -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com/rate_limit`
   - AI providers: check usage dashboard

---

#### Fallback mode active

**Symptoms:**
- AI features work but with reduced quality
- "Using fallback provider" in logs

**Causes:**
- Primary AI provider unavailable
- API key invalid for primary provider

**Solutions:**

1. **This is normal behavior:**
   The server automatically falls back to alternative providers

2. **Check primary provider:**
   - Verify API key is correct
   - Check provider status page
   - Verify billing/quota status

---

### GitHub API Issues

#### "Secondary rate limit"

**Symptoms:**
- 403 error with abuse message
- Operations blocked temporarily

**Causes:**
- Too many concurrent requests
- Large mutations in short time

**Solutions:**

1. **Wait 1-5 minutes:**
   Secondary rate limits are temporary

2. **Reduce concurrency:**
   - Don't run parallel operations
   - Add delays between requests

---

#### "GraphQL errors"

**Symptoms:**
- GraphQL query errors
- Partial data returned

**Causes:**
- Invalid query parameters
- Schema changes
- Permission issues

**Solutions:**

1. **Check parameters:**
   - Verify project/issue IDs are valid
   - Check field names match schema

2. **Update package:**
   ```bash
   npm update -g mcp-github-project-manager
   ```

---

#### "Project not found"

**Symptoms:**
- Cannot find project by ID
- Project operations fail

**Causes:**
- Invalid project ID format
- Project deleted or access revoked

**Solutions:**

1. **Verify project ID format:**
   - Projects v2 use GraphQL node IDs (e.g., `PVT_xxxxx`)
   - Get the ID from the project URL, or list projects with
     `manage_project` (action: `list`)

2. **Check project access:**
   - Verify you have access in GitHub UI
   - Ensure token has `project` scope

---

## Tool and Tool-Group Issues

### A Tool Is Missing From the Client

`MCP_TOOL_GROUPS` filters the exposed tool set by **group name**, not by tool
name. Check:

```bash
echo "MCP_TOOL_GROUPS=$MCP_TOOL_GROUPS"
```

Valid group names are `core`, `ai`, `agents`, `events`, `system`, or `all`
(default). A tool name in this variable (e.g. `manage_issues`) exposes
**nothing**. Only `discover_tools` is always exposed regardless of the setting.

### A Tool Call Returned an Error Result

Under MCP v2 a tool that runs and fails returns `{ content, isError: true }` —
the failure is visible to the model so it can recover, and it is **not** a
JSON-RPC error; the stable code is in `_meta.error`. JSON-RPC errors are
reserved for protocol faults, such as calling a tool that does not exist.
Arguments are validated against the declared `inputSchema` before the handler
runs, so a malformed call never reaches business logic. See
[TOOLS.md](TOOLS.md#error-semantics).

### `BudgetExhausted`

An AI tool refused with `BudgetExhausted` means the calling agent's token budget
has `hardStop` set and is used up. Check it with `agent_manage` `get_budget`;
raise it with `set_budget` (orchestrator principals and the local stdio operator
only; any other remote caller gets `PolicyDenied`) or wait for its reset period. This is the **per-agent**
budget; it is unrelated to `AI_SESSION_TOKEN_LIMIT`, which only makes optional AI
steps of one task-generation run fall back.

### `manage_sprints delete` Is Refused

Deleting a sprint is irreversible, so it needs `confirm: true` in the call.

### The Same `idempotencyKey` Is Rejected

A key may be reused only with the identical request (within 24 h it replays the
first result, flagged `replayed: true`). Reusing it with different arguments is
refused; use a new key for a different create.

### Calls Slow Down or Wait on Rate Limits

Once the remaining GraphQL points fall below `RATE_LIMIT_FLOOR` (default 100) the
server waits for the reset instead of spending the last points; a wait longer
than its cap surfaces as a rate-limit error. Lower the floor or reduce
call volume; see [CONFIGURATION.md](CONFIGURATION.md).

### `/events/*` Returns 503 or 401

The event routes require `EVENTS_AUTH_TOKEN` (sent as `Authorization: Bearer …`);
with no token configured they fail closed with 503. For trusted local development
only, `EVENTS_ALLOW_UNAUTHENTICATED=true` disables the check. The listener binds
`127.0.0.1` unless `HTTP_HOST` says otherwise — inside a container publishing
the port, set `HTTP_HOST=0.0.0.0`. An OAuth token without a `sub` claim is also
rejected with 401: have the authorization server issue `sub`.

### The Server Stops at Startup with `Invalid MCP_DENY_ACTIONS entry`

Every `MCP_DENY_ACTIONS` entry must name a registered tool and, after the dot,
one of its actions (or `*`). The message names the first bad entry and says
whether the tool or the action is unknown (for an action it lists the tool's
actions); fix the typo, or run `discover_tools` for the names. A2A writes
are `a2a.send_message` and `a2a.cancel_task`.

### `PROJECT_NOT_ALLOWED`

The `projectId` (or `manage_project` `owner` / `org`) belongs to an owner other
than `GITHUB_OWNER` and the owners in `GITHUB_REPO_ALLOWLIST`. Add `owner/*` to
`GITHUB_REPO_ALLOWLIST` and restart. `system doctor` warns when `PROJECT_ID` or
`A2A_PROJECT_ID` is outside the fence. The dashboard and the AG-UI stream answer
`403` with the same code.

### `PRINCIPAL_BUDGET_EXHAUSTED` or `PRINCIPAL_AGENT_LIMIT`

A remote principal is bounded across all its agents: `PRINCIPAL_BUDGET_TOKENS`
of AI spend in the budget period (deregistered agents count) and
`PRINCIPAL_MAX_AGENTS` live agents. Resume an existing agent by name instead of
registering a new identity, deregister agents you no longer need, or have the
operator raise the setting. Principals in `REMOTE_ORCHESTRATOR_PRINCIPALS` and
local stdio are exempt.

### `INSUFFICIENT_SCOPE` on the Dashboard

With OAuth, acknowledging, snoozing and unsnoozing insights need the
`DASHBOARD_WRITE_SCOPE` scope (default `dashboard:write`) in the token. Request
it from the authorization server; reads need only the read scopes.

### `LABEL_NOT_FOUND`, `UNKNOWN_ISSUE_TYPE` or `MILESTONE_HAS_OPEN_ITEMS`

`manage_issues` create / update did not drop anything silently: the issue was
written, but a label that is not in the repository was not set (`LABEL_NOT_FOUND`:
create it with `manage_labels create`, then update). An unknown issue `type` is
refused before anything is written; `list_issue_types` shows the repository's
types. Closing a milestone that still has open issues needs `confirm: true`
(`dryRun: true` lists them).

### `GITHUB_UNREACHABLE` or `GITHUB_OUTCOME_UNKNOWN`

Every GitHub request has a deadline (`GITHUB_REQUEST_TIMEOUT_MS`, default 20 s).
`GITHUB_UNREACHABLE` means a DNS, connection or TLS failure, or a read that hit
the deadline twice; it is transient. `GITHUB_OUTCOME_UNKNOWN` means a write may
have been sent: read the resource back before retrying. `GITHUB_REQUEST_TRACE=1`
prints one stderr line per request with its latency.

---

## Debug Mode

### Enabling Debug Logging

```bash
# Via environment variable
export LOG_LEVEL=debug
mcp-github-project-manager

# Via command line
mcp-github-project-manager --verbose
```

### What to Look For

Debug logs show:
- API requests and responses
- Authentication attempts
- Rate limit status
- Tool invocation details

### Example Debug Output

```
[DEBUG] GitHub API request: GET /repos/owner/repo
[DEBUG] Response: 200 OK (123ms)
[DEBUG] Rate limit: 4999/5000 remaining
[DEBUG] Tool invocation: manage_issues
[DEBUG] Parameters: { action: "create", title: "...", body: "..." }
```

---

## Getting Help

### Reporting Bugs

When reporting issues, include:

1. **Environment info:**
   ```bash
   node --version
   npm --version
   mcp-github-project-manager --version
   ```

2. **Debug logs:**
   Run with `LOG_LEVEL=debug` and capture output

3. **Steps to reproduce:**
   What exactly did you do?

4. **Expected vs actual:**
   What did you expect? What happened?

### GitHub Issues

Report bugs and feature requests at:
[GitHub Issues](https://github.com/kunwarVivek/mcp-github-project-manager/issues)

### Required Information for Bug Reports

```markdown
**Environment:**
- OS: [e.g., macOS 14.0]
- Node.js: [e.g., v20.10.0]
- Package version: [e.g., 1.0.0]
- MCP client: [e.g., Claude Desktop]

**Description:**
[What happened?]

**Steps to Reproduce:**
1. [First step]
2. [Second step]
3. [See error]

**Expected Behavior:**
[What should have happened?]

**Debug Logs:**
```
[paste relevant logs here]
```
```

---

## See Also

- [Configuration Guide](CONFIGURATION.md) - Complete configuration reference
- [Tool Reference](TOOLS.md) - <!-- count:tools -->21<!-- /count --> compound tools (<!-- count:actions -->210<!-- /count --> actions)
- [API Reference](API.md) - Service and infrastructure APIs
- [Deployment Guide](deployment.md) - Docker and client installation
