# src/infrastructure/agent — agent registry storage

Budget, checkout and staleness logic: `src/services/agent/CLAUDE.md`.

## Registry (`AgentStore.ts`)

- The registry is `registry.json` on the orphan branch `agent-registry`,
  written through the GitHub Contents API with sha compare-and-swap. A 409 on a
  stale sha re-reads and retries. It is **not** an issue body — never
  reintroduce read-modify-write on an issue (last-write-wins dropped
  registrations).
- **One classifier decides "lost the race".** `WriteConflict.ts` is used by every
  store that writes the branch (`AgentStore`, `RegistryBranchFile`,
  `RegistryAtomicCommit`, `OpsPolicyStore`, `InsightStateStore`); never add a local
  status/regex check. A lost compare-and-swap is: 409; 422 "not a fast forward" or
  "Reference cannot be updated" (what GitHub answers a non-force ref update under
  concurrency); 422 `"sha" wasn't supplied` on a create. A rule/protection message
  is never retried. When every attempt loses, the store throws
  `RegistryContentionError`; callers turn it into a typed refusal (`CLAIM_CONFLICT`).
- **A write GitHub answered with a 5xx may have landed: it is replayed, not surfaced.**
  `isAmbiguousWriteFailure` (same file) says a failure leaves that open: a 5xx,
  `GITHUB_SERVER_ERROR` / `GITHUB_OUTCOME_UNKNOWN`, or a connection that broke after the
  request left. Every CAS loop handles it through one `WriteReplay` like a lost race:
  re-read at once, `landed()` compares each written file's blob sha with the sha of the
  text the failed attempt wrote (a match returns without running the mutator again),
  a 125-250 / 250-500 / 500-1000 ms backoff before the next write. At most
  `MAX_AMBIGUOUS_REPLAYS` (3) replays, inside the loop's own attempt budget; the last
  error is rethrown unchanged, so a typed -31006 / -31008 stays typed. The precondition
  (blob sha, `expectedHeadOid`) is what makes it safe: a write that landed cannot land
  twice. A mutator can therefore be run on state that already holds its own write
  (`maybeLanded` is its extra argument; `RegistryBranchFile` mutators get none and must
  be idempotent): it must treat that as done (own record by id + `registeredAt`, own
  claim by agent + `claimedAt`, counts kept across the replay), and a refusal guard must
  not read its own landed state as a rival's. A new loop that writes the branch goes
  through `WriteReplay`, never a local status check.
- `commitRegistryFiles` (claim + agent in one commit) is ONE GraphQL
  `createCommitOnBranch` and starts from the head this process last wrote
  (`RegistryReadGuard.knownHead`, fed by every write): a stale guess loses the commit,
  or is confirmed on a refusal or a no-op, and is retried from the real head. The head
  is read from GitHub only when it is unknown, older than 30 s or proved stale, and
  then together with both files in ONE GraphQL query (`RegistryHeadRead.ts`:
  `ref.target.oid` + `Commit.file`), never as a ref read followed by file reads: the
  oid and the files are one snapshot, and that oid is the commit's `expectedHeadOid`. A
  file the query returns cut off (`Blob.text` stops at 512,000 bytes and flags
  `isTruncated`) is read with the slot's `readAt` at that same oid. `Commit.file` on a
  path that is not in the commit does NOT answer `null`: it fails the whole request with
  NOT_FOUND and drops the files that are there. `readRegistryHead` then answers
  `undefined` (as it does for a missing branch) and `commitRegistryFiles` reads the ref
  and both files at that commit, as it did before: the first claim of a repository, once.
- The token needs `contents: write`, and no branch ruleset may block the
  branch. A repo with no commits is refused: creating the file would make the
  orphan branch the default branch.
- Reads use `GET contents`; above 1 MB they switch to the Blobs API (≤ 100 MB).
- **Writes are field-level.** Mutate only through `createAgent` and
  `updateAgent(id, mutator)` (also `removeAgent`, `removeAgentCascade`). Every
  write goes through `mutateAgents`, which runs the mutator on the **fresh**
  record on each CAS attempt. Never do `getAgent → modify copy → write back` —
  it lost budget debits and heartbeats. Budget writes are deltas.
- `LegacyAgentRegistry.ts`: a legacy "Agent Registry" issue is imported once
  and rewritten to a pointer; only the import winner rewrites it. A corrupt
  legacy registry **fails closed**.

## Issue claims (`IssueClaimStore.ts`, `claims.json`)

- Who holds an issue is decided by the registry, not the board: `claims.json`
  on the registry branch (blob-sha CAS, one entry per issue number). The board
  `agent_claimed_by` is only its projection. Project-item writes are not
  conditional, so the board alone let two agents both "win".
- Use `AgentStore.acquireIssueClaim` / `releaseIssueClaim(issue, holders?)` /
  `getIssueClaim`; a record carries `kind` (`work` | `review`) and the
  `projectId`/`itemId` it was projected onto, so a release clears that board
  only. Release is holder-conditional — never drop another agent's claim.

- **A claim and the agent's `currentTaskId` are ONE commit.** Checkout and
  release use `AgentStore.acquireIssueClaimWithAgent` /
  `releaseIssueClaimWithAgent`, which call `commitRegistryFiles`
  (`RegistryAtomicCommit.ts`): read the branch head and both files at it, apply
  a mutator, then one `createCommitOnBranch` on that head (`expectedHeadOid`,
  never a force update). A moved branch (`STALE_DATA`, or a 422 non-fast-forward)
  is the CAS loss: re-read the head and files, re-apply the mutator, jittered
  backoff, bounded by `maxWriteAttempts`. The
  mutator runs once per attempt, so it must be a pure function of its
  arguments. Never write the claim and the agent record as two commits again —
  a crash between them left an orphan claim. Single-file writers (Contents API
  sha CAS) still work and retry when a combined commit moved the file.

## Hot state on the project item (`ItemHeartbeatStore.ts`)

- Heartbeat, progress and branch live in the claimed item's fields
  `agent_heartbeat_at`, `agent_progress`, `agent_work_branch` — not in registry
  commits. Only the latest beat is kept (no history).
- A missing field raises `MissingAgentFieldError`, which tells the user to run
  `agent_manage` action `setup_fields`. Auto-heal is in `AgentFieldProvisioner`.
- `ProjectFieldSetup.ts` creates the fields; a type conflict is a hard error.
- `agent_started_at` is the first work claim of an item: `BoardGateway.projectClaim` writes it
  only for a `work` claim whose caller holds no value for the item (the pool read and
  `readClaimItems` carry it), and `clearClaim` never clears it. `agent_claimed_at` is the current
  claim, or the review-wait clock after a hand-over, so claim-to-close measures read
  `startedAt ?? claimedAt` from the snapshot.

## Tests

`src/__tests__/unit/agent/` — `AgentStoreConcurrency`, `AgentStoreLargeRegistry`,
`AgentStoreMigration`. Update them when you change the CAS or the migration.
Use `helpers/FakeGitHub.ts` (models the Contents API CAS, 409 on a stale sha,
can pause writes to interleave writers).
