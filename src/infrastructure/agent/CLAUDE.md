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
- `commitRegistryFiles` (claim + agent in one commit) sends file contents inline in
  `createTree` (no blob round trip) and starts from the head this process last wrote
  (`RegistryReadGuard.knownHead`, fed by every write): a stale guess loses the ref
  update, or is confirmed on a no-op, and is retried from the real head. Read the head
  from GitHub only when it is unknown.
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
  (`RegistryAtomicCommit.ts`): read both files at the branch head commit, apply
  a mutator, then blob → tree (`base_tree`) → commit → `updateRef` **without
  force**. A non-fast-forward (422) is the CAS loss: re-read at the new head,
  re-apply the mutator, jittered backoff, bounded by `maxWriteAttempts`. The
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
