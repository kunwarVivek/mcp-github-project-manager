# Agentic Harness Integration

This guide explains how to drive the **agent orchestration layer** from any
agentic harness — Claude Code, Codex, Cursor, or a custom agent loop — with
**GitHub Projects as the task substrate**.

## Mental model

```
┌─────────────────────────────────────────────────────────────────────┐
│  Agentic Harnesses (Codex · Claude Code · Cursor · custom loops)    │
│  ── any client that speaks MCP                                      │
├─────────────────────────────────────────────────────────────────────┤
│  THIS MCP SERVER  = the operating layer                             │
│  · task discovery + claiming  · state transitions  · work intake    │
│  · budget enforcement        · liveness (heartbeats)  · subagents   │
│  · review workflow           · dependency awareness  · metrics      │
│  · PM coordination (assign, swarm status, rebalance)                │
├─────────────────────────────────────────────────────────────────────┤
│  GitHub = the task substrate (source of truth, human-visible)       │
│  · issues = tasks   · project v2 custom fields = claim state        │
│  · registry branch = agent registry   · comments = work products    │
└─────────────────────────────────────────────────────────────────────┘
```

Everything the server writes round-trips through GitHub artifacts, so humans,
agents, and the GitHub UI always see identical state. No external database is
required.

## The agent loop

A worker agent cycles through these steps (see
[`examples/basic/agent-loop.ts`](../examples/basic/agent-loop.ts) for a runnable
reference loop — `--project <id> [--create-demo-task] [--reject]` runs a worker and a
reviewer against a live server, `--plan` prints the sequence — and the exported
`runAgentLoop(client, config)` helper):

1. **`agent_work/register`** — join the registry (name, role, runtime, capabilities).
2. **`agent_work/checkout_task`** — claim the next task using a strategy:
   - `highest_priority` — priority labels (`P0`–`P3` or `priority:critical|high|medium|low`) then skill match
   - `oldest_first` — longest-created first
   - `skills_match` — best capability/label match
   - `milestone_deadline` — soonest milestone `dueOn` first
   - `ai` — LLM-ranked selection (falls back to deterministic ranking when AI is unavailable)
   - `reviewQueue: true` — for reviewer agents; claims from the review queue instead
   - `skipBlocked: true` — skips tasks whose declared blockers are still open. The native `blocked by` edge decides; the `Blocked by #N` / `Depends on #N` / `blocked` label references are the fallback
   - `view: "<name>"` — claims from a named project view: the view's own order decides which task is handed out first (`manage_project/list_views` shows the filter and the order the view stores)
3. **`agent_work/get_task_context`** — pull enriched context (issue, parent, milestone, related issues, coding standards from `CLAUDE.md`/`AGENTS.md`, acceptance criteria, and — when AI is configured — suggested criteria, complexity estimate, and implementation guidance).
4. **`agent_work/heartbeat`** — report liveness/progress. Stored as `agent_heartbeat_at` / `agent_progress` / `agent_work_branch` on the claimed project item (no registry commit per beat); surfaced in `get_activity` with `heartbeatSource`. Projects created before these fields existed are healed automatically: the first `checkout_task` or heartbeat per server process creates any missing `agent_*` field (additive; a field of the wrong type is a hard error). If the token lacks project admin rights, the call fails with a message telling you to run `agent_manage setup_fields` with an admin token.
5. **`agent_work/submit_work_product`** — record the branch and PR. With the default team policy (`workLoop.requireLinkedPr`) the PR must exist and close the issue.
6. **`agent_work/submit_for_review`** — move the task into the review queue (`withdraw_submission` takes it back).
7. **Reviewer agents** claim from the queue with `checkout_task { reviewQueue: true }` and either **`approve_task`** (completes + closes; a different agent than the submitter) or **`reject_task`** (feedback required; the task is held for its author, who takes it back with `checkout_task { issueNumber }` and receives `reworkFeedback`). `complete_task` closes directly only when `workLoop.requireReview` is off.
8. **`agent_manage/record_usage`** — report token spend so budgets stay accurate and hard stops trigger.
9. **`agent_manage/get_metrics`** — observe swarm health (throughput, cycle time, budget burn, staleness).


## PM coordination

A project-manager agent (or a human using MCP tools) can orchestrate the swarm
without relying on self-service checkout:

### Task materialization

The `ai_generate/materialize_tasks` action bridges PRD→GitHub:

1. **`ai_generate/draft_prd`** — produce a PRD from a project idea (`apply: true` stores it as a `prd` issue).
2. **`ai_generate/generate_tasks`** — break the stored PRD into tasks with dependencies.
3. **`ai_generate/materialize_tasks`** — create milestones, sprints, and issues
   on the target project, sequenced bottom-up by the dependency graph.

Each phase gets its own milestone and sprint (GitHub Projects V2 iteration).
Issues are added to the project and assigned to their phase's sprint.

### Direct task assignment

Instead of letting agents self-select, a PM can assign a specific issue:

```json
{"tool": "agent_manage", "arguments": {
  "action": "assign_task",
  "agentId": "agent-abc123",
  "projectId": "PVT_...",
  "issueNumber": 42
}}
```

This bypasses checkout strategies and atomically claims the issue for the agent.

### Swarm monitoring

```json
{"tool": "agent_manage", "arguments": {"action": "get_swarm_status"}}
```

Returns counts per state (`exhausted`, `stale`, `blocked`, `working`, `idle`,
`offline`; each agent is in exactly one, and the counts sum to `totalAgents`) and
a page of agents, most urgent first, each with its `health`, current task and
heartbeat age.

### Workload rebalancing

```json
{"tool": "agent_manage", "arguments": {"action": "rebalance_workload"}}
```

Redistributes tasks from overloaded agents to idle ones.

### Convergence loop

Drive the project toward completion in one call:

```json
{"tool": "agent_manage", "arguments": {"action": "converge_project", "projectId": "PVT_..."}}
```

Iterates all open issues in the project: validates work products, auto-approves
passing work, auto-rejects failing, auto-decomposes fix subtasks.

For multi-iteration convergence:

```json
{"tool": "agent_manage", "arguments": {"action": "converge_until_done", "projectId": "PVT_...", "iteration": 1}}
```

Returns progress report + suggested next actions. Call in a loop, incrementing
`iteration`, until `done: true`.

## Harness setup

The server is a plain MCP server — any harness that speaks MCP works. Install it
per [CONFIGURATION.md](CONFIGURATION.md#mcp-client-configuration-examples).
Example for Claude Code CLI:

```bash
claude mcp add github-project-manager -- npx -y mcp-github-project-manager
```

With env vars:

```json
{
  "mcpServers": {
    "github-project-manager": {
      "command": "npx",
      "args": ["-y", "mcp-github-project-manager"],
      "env": {
        "GITHUB_TOKEN": "your_token",
        "GITHUB_OWNER": "your_org",
        "GITHUB_REPO": "your_repo"
      }
    }
  }
}
```

### One-time project setup

Before agents can claim tasks, the project needs the agent custom fields
(`agent_claimed_by`, `agent_claimed_at`, `agent_started_at`, `agent_status`, `agent_work_branch`,
`agent_pr_number`). Provision them idempotently:

```json
{"tool": "agent_manage", "arguments": {"action": "setup_fields", "projectId": "PVT_..."}}
```

### Review workflow roles

The `reviewer` role is first-class: register reviewers, have them claim from the
review queue (`checkout_task { reviewQueue: true }`), then `approve_task` /
`reject_task`. Reviewers can enforce quality gates before work reaches
`completed`.

## Multi-harness safety

The layer is safe under concurrent use by multiple harnesses:

- **Atomic claims** — checkout re-verifies the claim is still free immediately
  before writing (`agent_claimed_by` TOCTOU guard); concurrent claims lose
  cleanly instead of double-assigning.
- **One task, one board** — a task that is already claimed on another project
  board is not handed out a second time: the claim path reads every board the
  issue is tracked on (including archived items) and skips it.
- **Registry concurrency** — the registry is `registry.json` on the
  `agent-registry` branch, written through the Contents API with sha
  compare-and-swap. A write against a stale sha is rejected (409); `AgentStore`
  re-reads, re-applies the change on the fresh list and retries, so parallel
  heartbeats/registrations never silently drop a registered agent, and sustained
  contention raises an error instead of losing the update. The token needs
  `contents: write` and the `agent-registry` branch must not be locked by a
  ruleset. A repository that still has the old "Agent Registry" issue is
  migrated on first use: its agents are imported and the issue becomes a pointer.
- **Stale recovery** — `agent_manage/reclaim_stale` returns tasks from agents
  whose heartbeats have lapsed (the team policy's per-role limit, default 30 min) to the unclaimed pool
  and marks those agents offline.
- **Automatic self-healing** — the server also runs the **auto-reclaim
  scheduler** in the background (every `AGENT_RECLAIM_INTERVAL_MS`, default 5
  min): it detects agents whose heartbeat is older than their role's limit in the team
  policy (`system update_policy`, `stale.defaultMinutes` / `stale.perRole`; default 30), reclaims their tasks, flags them `offline`, and posts an audit
  comment on each reclaimed issue. A crashed harness no longer blocks a task
  forever — the swarm heals itself without a human dispatcher.

## Self-healing in practice

When a harness dies mid-task (laptop closed, process killed, context window
hit), its heartbeats stop. Within one reclaim interval the scheduler:

1. Detects the stale agent (no heartbeat for longer than the team policy's stale limit for its role).
2. Clears the issue's `agent_claimed_by` / `agent_claimed_at` fields (`agent_started_at` stays) and sets
   `agent_status` back to `unclaimed` — the task returns to the pool.
3. Posts an `## Agent Task Auto-Reclaimed` comment on the issue so humans and
   other agents see why it was released.
4. Marks the agent `offline` in the registry (visible in `get_activity`).

The task is then claimable by the next agent. Tune the loop via
`AGENT_RECLAIM_ENABLED` / `AGENT_RECLAIM_INTERVAL_MS`; the stale limit itself lives in the team policy (`system update_policy`)
(see [docs/CONFIGURATION.md](CONFIGURATION.md#agent-orchestration)).

## Subagents

Agents can register children with `parentAgentId`. Children inherit the parent's
task context and budget; deregistering a parent cascades to all descendants.

## Budget enforcement

Budgets live on the agent record. Spend the server itself incurs is metered
server-side: `AIServiceFactory.getModel` wraps every model with middleware that
accumulates provider-reported usage, and the dispatcher debits the calling agent's
budget **once per tool call** (not per AI call); tokens spent by a call that throws
or times out are debited too. A failed debit is retried once, then parked as an
unpaid debit (`unpaid-debits.json` on the registry branch), logged, and flagged on
the result as `_meta.budgetDebitFailed`; the next `checkout_task` settles it first,
and `deregister` is refused `DEBITS_UNSETTLED` while debits are owed. An agent's own
runtime spend never reaches the server, so agents report it via `record_usage`.
`get_budget` returns remaining tokens and warning/exhaustion flags. With `hardStop`
set, an exhausted budget flips the agent to `budget_exhausted` and AI tools refuse
with `BudgetExhausted` (`isError` result, `_meta.error` carries remaining/limit).
For a remote caller the budget is also bounded per principal: `register` caps a new
agent's budget (`AGENT_REGISTER_BUDGET_CAP_TOKENS`), a principal's agents together
may spend `PRINCIPAL_BUDGET_TOKENS` (`PRINCIPAL_BUDGET_EXHAUSTED`) and own
`PRINCIPAL_MAX_AGENTS` live agents, and only orchestrator principals or the local
stdio operator may `set_budget`.
This per-agent budget is distinct from `AI_SESSION_TOKEN_LIMIT`, the per-operation cap
on one task-generation run.

## Retry safety and audit

Create actions accept an `idempotencyKey`, so an agent that retries after a lost
response does not create a duplicate (the first result is replayed). Every
state-changing tool call can be recorded in the mutation audit log
(`AUDIT_LOG_ENABLED`), with the agent id as the actor.

## E2E verification

The seed (`scripts/seed/`, real GitHub API) exercises the whole lifecycle end-to-end through the MCP
interface — tool presence, field provisioning, register → checkout → context →
heartbeat → work product → review → approve, budgets, crash-recovery reclaim,
and metrics:

```bash
npm run build        # or: pnpm run build
GITHUB_TOKEN=$(gh auth token) npm run seed:smoke
```

It runs against the scratch repo named by `SEED_GITHUB_OWNER` / `SEED_GITHUB_REPO` and
cleans up after itself. See [docs/e2e-testing-guide.md](e2e-testing-guide.md) for the broader suite.

## Reference

- Tool reference: [docs/TOOLS.md](TOOLS.md#agent_work)
- Architecture: [docs/architecture.md](architecture.md)
- Example loop: [`examples/basic/agent-loop.ts`](../examples/basic/agent-loop.ts)
