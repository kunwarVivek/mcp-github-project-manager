# src/services/agent — orchestration, heartbeats, budgets

Storage rules: `src/infrastructure/agent/CLAUDE.md`. Terms: `/CONTEXT.md`.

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
  pool. A refused checkout (held task, budget, debits) never touches GitHub.
- Round trips are budgeted (`TaskCheckoutService.roundTrips.test.ts`: claim
  <= 11, heartbeat <= 2, release <= 8). Board writes go in ONE aliased mutation
  (`writeItemFields`); never add a read before or after it — the registry claim
  already decided the winner. Field ids are cached 5 min (`loadFieldMap`);
  checkout primes the heartbeat target (`ItemHeartbeatStore.remember`). Read the
  registry once per call and pass the record on (`getBudgetStatus(id, known)`).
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
  `staleMinutesFor(policy.stale, agent.role)`; `agentIds` narrows the sweep. A
  `budget_exhausted` status survives release, verdict and reclaim
  (`statusAfterRelease`).

## Tests

`helpers/InMemoryAgentStore.ts` when you do not need the CAS; `helpers/FakeGitHub.ts` when you do.
