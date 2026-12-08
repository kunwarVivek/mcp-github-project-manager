# src/infrastructure/github/auth — credentials

`GitHubAuth` / `resolveGitHubAuth()` is the single credential seam. Build
repositories only from a `GitHubAuth`. Never read `process.env.GITHUB_TOKEN`.

## Chain (`selectGitHubAuth.ts`, first hit wins)

1. GitHub App installation — needs all three of `GITHUB_APP_ID`,
   `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_INSTALLATION_ID`; a partial set falls through.
2. `--token` CLI flag
3. `$SECRETS_DIR/GITHUB_TOKEN` file
4. `GITHUB_TOKEN` env
5. stored OAuth token (`auth login`, `oauth/`)
6. `gh auth token --hostname github.com` (`gh/GhTokenSource.ts`) — used only if gh returns a token

None → boot fails and lists every method.

- Re-resolved on **every tool call** (`createGitHubFactory()`), so rotation
  works. `index.ts` also resolves once at boot to fail fast and log the mode.
- Under `NODE_ENV=test` the whole chain returns a fixed `"test-token"` unless
  `E2E_REAL_API=true`. The gh tier is also off under test and with
  `GH_CLI_TOKEN_FALLBACK=false`, so tests never shell out.
- gh tier: token cached 60 s; a 401 forces a re-read and one retry
  (`credentials.ts`), but a re-read within 1 s of the last is skipped.
  `GH_CLI_USER` pins the account (must match `^[A-Za-z0-9][A-Za-z0-9-]*$`);
  a changed value drops the cache. Missing `project` scope → startup warning
  with `gh auth refresh -h github.com -s project`.
- **`selectGitHubAuth.ts` must never import `src/env.ts`.** The `auth` CLI
  reuses it without the server's import-time config checks.

## OAuth device flow (`oauth/`)

- CLI entry is `build/bin.js auth login|status|logout` (`src/bin.ts` routes
  `argv[2]==="auth"` to `auth-cli.ts`). `build/index.js` has no auth commands,
  because importing `env.ts` validates config at import time.
- Vars: `GITHUB_OAUTH_CLIENT_ID` (required), `GITHUB_OAUTH_CLIENT_SECRET`
  (revoke on logout only), `GITHUB_OAUTH_SCOPES` (default `repo project read:org`),
  `GITHUB_OAUTH_TOKEN_FILE` (default `$XDG_CONFIG_HOME/mcp-github-project-manager/github-oauth.json`).
- Token store: file 0600 in a 0700 dir, atomic temp+rename write. A file with
  group/other bits is refused (`insecure-permissions`).
- `oauth/StoredOAuthAuth.ts` builds its own Octokit for refresh — the one
  allowed exception to the factory rule.
