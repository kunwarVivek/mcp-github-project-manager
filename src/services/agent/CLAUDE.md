# src/services/agent — orchestration, heartbeats, budgets

Storage rules: `src/infrastructure/agent/CLAUDE.md`. Terms: `/CONTEXT.md`.

## Claim lifecycle (the seams)

`TaskCheckoutService` is a thin facade. The work lives in `ClaimPool` (the one
capped board read, shared by pool and snapshot via
`infrastructure/github/board-item-fields.ts`), `ClaimLifecycle` (checkout,
release, complete, heartbeat), `ReviewWorkflow` (submit, withdraw, approve,
reject), `StaleReaper` (reclaim and the orphan-claim sweep) and `ClaimContext`
(shared end-of-claim plumbing). Every board read/write of claim fields goes
through `infrastructure/agent/BoardGateway`. The legal moves, the guards run
inside the atomic commit (`checkoutRefusal`: held, exhausted) and the
review/lineage rules are the pure `src/domain/claim-state-machine.ts`.

- Ending a claim (release, complete, verdict, reclaim) clears the board, then
  drops the `claims.json` entry and updates the agent pointers in ONE registry
  commit (`endClaim`); the claim stays until that commit, so a retry or the
  orphan sweep (`reclaim_stale`, `orphanClaimsFreed`) finishes a crashed end.
  The pool excludes issues with a live (non-orphan) registry claim.
- Review needs a registry `needs_review` record (board `review` alone is not a
  submission) and a reviewer outside the submitter's ancestor/descendant tree;
  approve re-checks the PR (`PR_CLOSED`). Convergence never closes a task itself.
- `needs_review` and `budget_exhausted`: a budget update never overwrites
  `needs_review`; checkout never clears `budget_exhausted`. A budget outlives
  its record (`agent-budgets.json`, by agent key). `set_budget` is for
  orchestrator principals and stdio; `budgetTokens` at register is capped for
  other remote callers and ignored for an existing identity.
- An unpaid debit is never evicted: over the cap or TTL it is folded into a
  standing `consolidated:<owner>` debit, so checkout stays closed.

## Heartbeat and staleness

- `TaskCheckoutService` writes the registry only on a **cold** change (status
  or task) or when an idle agent's registry beat is older than the 30-min stale
  window (`DEFAULT_HEARTBEAT_TIMEOUT_MINUTES`). Every other beat goes to the
  project item (`ItemHeartbeatStore`). A subagent beat also refreshes an idle,
  stale parent.
- `AgentHeartbeatResolver`: staleness = the **newer** of item beat and registry
  beat. A false-stale reading un-claims live work. Cost: one GraphQL request
  per 25 claimed issues.
- `AgentFieldProvisioner` heals missing `agent_*` fields additively on the first
  checkout/heartbeat per process. Concurrent first calls share one promise
  (module-level `inFlight` map). A permission failure returns the
  `setup_fields` / project-admin message and retries on the next call.

- One stale rule for the fleet: `AgentStaleness.ts` (`isAgentStale`,
  `staleThresholdMs`, default 30 min). Swarm, activity, metrics, smart_assign,
  rebalance and cleanup all use it and all name the parameter
  `staleAfterMinutes`. Any status can be stale, blocked included.
- One health verdict per agent: `src/domain/agent-health.ts`
  (`classifyAgentHealth`: exhausted, offline, stale, blocked, working, idle; one
  state each). `swarmStatus`, `agentHealth` (`get_budget`), the attention brief
  (`briefs/swarm-attention.ts`) and the insight detectors (`classifySnapshotFleet`)
  all call it: never re-derive exhausted/stale/idle from a status string. Exhausted
  is the budget counters (`isBudgetSpent`), never the registry status alone.
- `AgentRegistryCleanupService` never removes an agent holding a claim
  (`currentTaskId`) or a budget-exhausted one, and cascades like `deregister`.
  `AgentAssignmentService` and `ProjectConvergenceService` read the whole board
  through `GitHubProjectItemRepository.listAllIssueItems` (paginated) and never
  offer an already-claimed issue.
  `AgentAssignmentService` and `TaskCheckoutService` offer no container
  (`ClaimableWork.isWorkContainer`: type `Epic`/`PRD`, an `epic`/`prd` label, or
  open sub-issues); its sub-issues are the work.

## Claims

- The claim pool is the open items of ONE project (`CheckoutOptions.projectId`
  is required; the dispatcher fills `PROJECT_ID`). There is no repository-wide
  pool. A refused checkout (held task, budget, debits) still costs the one pool query: it
  starts beside the registry reads (the longest read of a checkout) and is dropped unread.
  It never writes to GitHub.
- Round trips are budgeted (`TaskCheckoutService.roundTrips.test.ts`: claim
  <= 11, heartbeat <= 2, release <= 8). Board writes go in ONE aliased mutation
  (`writeItemFields`); never add a read before or after it — the registry claim
  already decided the winner. Field ids are cached 5 min (`loadFieldMap`, which
  joins a read already in flight); checkout primes the heartbeat target
  (`ItemHeartbeatStore.remember`). Read the registry once per call and pass the
  record on (`getBudgetStatus(id, known)`).
- What a claim waits for is the sequential chain, not the request count
  (`TaskCheckoutService.requestPlan.test.ts` pins both on a fake clock). Warm:
  checkout = pool read -> registry commit -> board write; release = board
  item read -> board clear -> registry commit -> comment. After a pause longer
  than the remembered registry head lives (30 s) the commit is preceded by ONE
  head read (`GET head` in the plan: the branch head and both registry files in a
  single GraphQL query, `RegistryHeadRead.ts`), never a ref read followed by file
  reads (except for the first claim of a repository, which has no `claims.json` yet:
  GitHub fails that query, and the ref and the files are read as before). Each arrow is an
  invariant (the registry decides before the board shows it; the board is
  cleared before the registry drops the claim; the comment follows the commit),
  so do not overlap them. What may overlap does: a board scanned before is read
  as ONE round trip (`fetchPool` -> `scanPages` asks for the cursors the last scan
  followed together and uses each only if it is the real cursor of the page
  before; a wrong guess costs requests, never rows), and the field ids start
  loading beside the registry commit (checkout) or the board item read
  (release), never before `ensure`.
- A checkout with `labels` reads the pool through GitHub's project filter first
  (`items(query: "label:\"a\",\"b\"")`, `anyLabelFilter` in
  `infrastructure/github/project-filter.ts`: ANY of the labels, as the pool
  judges them): one small page instead of every page of the board. The filter's
  SELECTION is eventually consistent (it trails the board by 1-2 s; the rows it
  returns are live), so it only decides which rows are read. Every row is still
  judged on its live data (a stale positive is dropped), and the whole board is
  read when the filtered read holds no claimable task, when a claimable task's
  body names a blocker the filtered read does not hold (`narrowedReadAnswers`),
  or when the registry holds back every task it offered (`readClaimPool().widen`,
  used by `checkoutTask`): a task that just appeared is never reported as "no
  task". The review queue and a direct assignment ignore `labels` and never
  narrow; a label the filter cannot take literally (a quote, a comma, `*`, ...)
  skips the filter, and so does any request with one such label among others.
  Do not add `is:open` or other qualifiers without the same fallback rule.
- `checkoutTask` takes the registry claim first (`acquireIssueClaim`), then
  writes the board; a lost race is `CLAIM_CONFLICT`, a failed board write rolls
  the registry claim back. `clearClaimFields(issue, status, holders)` is owner-
  and board-conditional: a non-holder gets `ClaimLostError` -> `CLAIM_LOST` and
  the holder's claim is untouched. `"released"` returns a reviewer's claim to
  `review`, anything else to the pool.
- A reviewer claim (`reviewQueue`) leaves board status `review`; the review
  queue skips claimed items and picks the oldest.
- Direct assignment (`issueNumber`, `assign_task`, `smart_assign`) applies the
  pool's eligibility: `TASK_BLOCKED` / `TASK_NOT_CLAIMABLE` unless
  `skipBlocked: false`. Orphan claims are freed by `agent_manage release_claim`
  (`releaseOrphanClaim`), never a claim a registered agent still holds.

## Budgets (`AgentBudgetService`, ADR-001, ADR-011)

- Counters split by provenance: `meteredTokens` (server-measured) +
  `reportedTokens` (`record_usage`); `usedTokens` is derived, never set.
  Legacy records without the split are migrated on read.
- Subagents (`parentAgentId`) have no budget. `resolveBudgetOwner` walks to the
  root with a cycle guard and `MAX_AGENT_HIERARCHY_DEPTH` — a malformed
  registry must never hang a caller. A subagent cannot check out tasks alone.
- Metered debits happen **once per tool call** in `ToolDispatcher`, never per
  AI call (each debit is a registry commit). `debitMeteredWithRetry` retries
  once, then records into `UnpaidDebitLedger` and never throws.
- `UnpaidDebitLedger` is in-memory only (`shared` singleton, max entries, TTL);
  it is lost on restart. `checkout_task` settles it first and **refuses** the
  checkout while any debit stays unsettled. A debit for an unregistered agent is dropped.
  `deregister` settles the debits its roots owe first and is refused `DEBITS_UNSETTLED`
  while any stays unpaid, so a re-registration (new id) cannot shed them.
- The per-session `TokenBudgetManager` (`AI_SESSION_TOKEN_LIMIT`, 0 = unlimited)
  is a different budget. Do not merge them.

## Work loop gates (ops policy `workLoop`, defaults strict)

- `TaskCheckoutService` takes an `OpsPolicyProvider` (8th constructor param; the
  executors pass `lazyOpsPolicy`, resolved on first use). `requireReview`:
  `completeTask` refuses `REVIEW_REQUIRED`; the only exit is
  `submitForReview` -> another agent's `approveTask` (approve closes the issue,
  never merges). `reviewedByMerge` is server-side evidence (Copilot bridge, PR
  merged on GitHub), never an agent-supplied flag.
- `requireLinkedPr`: `WorkProductService.submitWorkProduct` (holder-only) and
  `submitForReview` need a PR that exists and closes the issue
  (`PrLinkage.checkPrLinksIssue`: `closingIssuesReferences` or a closing keyword).
  `noPrReason` counts only when the policy has `requireLinkedPr` off.
- `rejectTask` requires feedback and holds the task for its author
  (`Agent.reworkReservation`, 30 min): the pool skips it for everyone else; a
  direct `issueNumber` checkout is exempt.
- A heartbeat is `working` or `blocked`; `needs_review` is refused. A blocked
  beat writes board `agent_status=blocked`, the next working beat `in_progress`.
- `reclaimStaleTasks(timeoutMinutes?)`: no flat limit = each agent judged by
  `staleMinutesFor(policy.stale, agent.role)`; `scope` (`agentIds`, `namePattern`)
  narrows the sweep. A `budget_exhausted` status survives release, verdict and
  reclaim (`statusAfterRelease`).
- `register` is idempotent by `agentKey(name, runtime, owner login)`: an existing
  record comes back (`resumed: true`) with budget, claims and task. Another
  process (`Agent.instanceId`, `PROCESS_INSTANCE_ID`) holding a record that is
  still live is refused `AGENT_KEY_IN_USE`; a stale one is taken over. A heartbeat
  re-stamps the instance once, so steady-state beats cost no registry write.
- Every product-driven board status write carries `Status Entered At` in the same
  field-write call (`statusEnteredWrites`; heartbeat and convergence paths too). A
  status written by hand (`manage_project.set_field_value` on `Status` or
  `agent_status`) is stamped through `BoardGateway.stampStatusEntered`. Moves made
  in the GitHub UI are not observed: those items age from the last stamp.
- `withdrawSubmission` on a task whose issue is closed or on no board ENDS the
  submission in the registry only (agent pointer and review entry; answers ok
  with a warning); `reclaim_stale` does the same for submitters of such tasks
  (`deadSubmissionsFreed`; a closed issue whose board item is still in `review`
  is kept for `approve_task`). `release_task` stays refused `CLAIM_HELD` for a
  submitter and names `withdraw_submission` as the one way out.
- `withdrawSubmission` restores a `needs_review` task to its submitter in one
  registry commit (`acquireIssueClaimWithAgent`); `workLoop.reviewerRoleRequired`
  makes `checkReviewable` refuse non-reviewer agents `NOT_A_REVIEWER`.

## Tests

`helpers/InMemoryAgentStore.ts` when you do not need the CAS; `helpers/FakeGitHub.ts` when you do.
