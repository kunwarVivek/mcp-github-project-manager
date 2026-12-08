---
name: release
description: Cut a release of mcp-github-project-manager to npm and GitHub. User-invoked only, because it pushes a tag that publishes the package.
disable-model-invocation: true
argument-hint: "[patch|minor|major|X.Y.Z]"
---

# Release

`npm run release` (`scripts/release.js`) already refuses to run unless the tree
is clean, the branch is `main` and equals `origin/main`, `CHANGELOG.md`
`[Unreleased]` has content, and the tag and npm version are new. It runs
build → typecheck → lint → test, cuts the changelog, pushes the commit and tag,
then waits for `.github/workflows/release.yml` (the only publisher, npm via
OIDC) and verifies both releases. Do not repeat what it does — do the parts it
does not.

## Before

1. `bd list --status=in_progress` — close or hand off anything finished; nothing
   half-done may ship. Run `bd dolt push` only if the user agrees.
2. `pnpm run check:lockfiles` — the release script does not check that the
   two lockfiles agree.
3. `pnpm run check:docs` — the release script does not check doc counts.
4. Read `git log <last tag>..HEAD` and make sure `CHANGELOG.md` `[Unreleased]`
   describes every user-visible change (breaking changes first). Commit it.
5. Pick the bump from `$ARGUMENTS`; if empty, propose one from the changelog
   (breaking → major, feature → minor, fix → patch) and ask.

## Release

**Stop and get an explicit "yes" from the user with the exact version before
this step.** It pushes to `main` and publishes to npm; it cannot be undone
(npm versions cannot be reused).

```bash
npm run release -- <bump-or-version> --yes
```

The script blocks until npm and the GitHub release are live (up to ~10 min).
On failure, report the script's error verbatim; do not retry a push or delete a
tag without asking.

## After

`bd create` follow-ups for anything deferred, and report the npm and GitHub
release URLs the script printed.
