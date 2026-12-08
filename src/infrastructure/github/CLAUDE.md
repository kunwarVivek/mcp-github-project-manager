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
  yourself; do not read the rate budget yourself.
- Register with `createRepository(Class)` in `GitHubRepositoryFactory`.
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
- Native capability (`blockedBy`, `issueType`) is detected only from GraphQL
  schema-error text, then falls back to labels (`native-capability.ts`). Let
  every other error surface.

## Rate limits

- `RateLimitManager.acquire` waits for the reset when remaining points drop
  below `RATE_LIMIT_FLOOR` (default 100). If the reset is further than
  `maxWaitMs` (60 s) it throws `RateLimitError` instead of waiting.
- Only the `graphql` and `core` pools are tracked; search is not.
- A rate-limit wait or exhaustion is never retried by the executor.
