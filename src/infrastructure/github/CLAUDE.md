# src/infrastructure/github — GitHub API access

Credentials: `auth/CLAUDE.md`. This file covers repositories and requests.

## Construction

- `GitHubRepositoryFactory.fromAuth(auth, owner, repo)` is the only entry (private
  constructor) and the only `new Octokit` outside `auth/`. Never build an
  Octokit or pass a token string elsewhere. `GitHubConfig` holds owner, repo and
  projectId — no token.
- The factory pins `X-GitHub-Api-Version` (`GITHUB_REST_API_VERSION`) once via a request
  hook, and sets no `Accept` previews or `GraphQL-Features` headers (Projects v2 and
  sub-issues are GA). Never add them per call.

## Add a repository (`repositories/`)

- Extend `BaseGitHubRepository` (`repositories/BaseRepository.ts`); constructor `(octokit, config)`.
- GraphQL: `this.graphql<T>(query, vars)` — owner/repo are merged into vars.
- REST: `this.rest(octokit.rest.x.y, params)` — owner/repo are filled in.
- Both go through `GitHubRequestExecutor.run` (rate-limit gate → retry →
  `GitHubErrorHandler.handleError`). Do not catch and re-wrap GitHub errors
  yourself (a typed `GitHubApiError` passes through `handleError` unchanged);
  do not read the rate budget yourself.
- Replay safety is explicit. `graphql()` treats a `mutation` document as
  non-idempotent; `rest()` and `executor.run` default to non-idempotent, so
  pass `{ idempotent: true }` for reads and PUT-style sets. A non-idempotent
  call is retried only when it provably never left the machine (DNS, refused
  connection) or was rate-limited; a 5xx or reset is never replayed.
- Node ids bypass `forRepo()`. Before a mutation uses a caller-supplied node
  id, call `assertNodesInAllowedRepos([...ids])` (BaseRepository); it throws
  `RepoNotAllowedError` for a node outside `GITHUB_REPO_ALLOWLIST`.
- Add a `createXRepository()` method to `GitHubRepositoryFactory` that does `new XRepository(this.octokit, this.config)`; there is no generic constructor helper.
- Test with `vi.mock("@octokit/rest")` + a hand-built `mockOctokit` wrapped by
  `asOctokit` (`src/__tests__/helpers/mockTypes.ts`); see
  `unit/infrastructure/github/repositories/GitHubMilestoneRepository.test.ts`.
  Repositories do not use nock.

## Projects v2 / GraphQL traps

- Every selection of the `ProjectV2FieldConfiguration` union must use
  `projectFieldUnionSelection()` (`project-field-fragments.ts`). A missing
  member fails the whole query.
- Only DATE, ITERATION, MULTI_SELECT, NUMBER, SINGLE_SELECT, TEXT fields can be
  created; built-in fields give a schema error (`util/graphql-helpers.ts`).
- GraphQL `Date` is `YYYY-MM-DD`; ISO timestamps are rejected. Unknown option
  colors fall back to `GRAY` (closed enum).
- Mutations take **node IDs**. Use the `resolve*NodeId(s)` helpers in
  `BaseRepository.ts`. `resolveLabelNodeIds` silently skips missing labels.
- Paginate with `collectConnection` (`util/paginate.ts`): hard cap
  `MAX_CONNECTION_PAGES` = 10 × 100 nodes, then a warning — not an error.
- Dependencies (`blockedBy`), sub-issues and issue types are native-only: no
  schema-error sniffing, no `blocked-by:#N` / `type:x` label emulation. A
  GraphQL schema error surfaces ([ADR-023](../../../docs/adr/023-github-com-native-only.md)).
  The issue type catalogue is `repository { issueTypes }` (works for user and
  org owners). `findByOwner` uses `repositoryOwner(login)`, never
  `user()`+`organization()` in one query (one of them errors).

## Rate limits

- `RateLimitManager.acquire` waits for the reset when remaining points drop
  below `RATE_LIMIT_FLOOR` (default 100). If the reset is further than
  `maxWaitMs` (60 s) it throws `RateLimitError` instead of waiting.
- Only the `graphql` and `core` pools are tracked; search is not.
- A rate-limit wait or exhaustion is never retried by the executor. A 403/429 with
  `retry-after` (which wins over `x-ratelimit-reset`) is retried only when the wait is
  at most 30 s; a longer window surfaces as `RateLimitError`.
