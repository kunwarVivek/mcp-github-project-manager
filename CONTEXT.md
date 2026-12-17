# Domain Glossary

## Token Provenances

- **Metered tokens** — Token usage measured by the server at the AI provider boundary (via AI-SDK middleware). The server sees the real spend as the provider reports it. Stored as `meteredTokens` on `AgentBudget`.

- **Reported tokens** — Token usage asserted by the external agent via the `record_usage` tool. Unverifiable by the server — the agent is trusted to report honestly. Stored as `reportedTokens` on `AgentBudget`.

- **Estimated tokens** — Approximate token count from a words × 1.3 heuristic (`TokenCounter.estimate`). Used for prompt-size gating and quality metrics. Never touches the agent budget.

- **Used tokens** — Derived sum: `meteredTokens + reportedTokens`. This is the single number enforcement checks against `totalTokens`. Kept for backward compatibility; not independently settable.

## Agent Hierarchy

- **Agent** — A registered autonomous actor (engineer, reviewer, PM, etc.) that can claim tasks, report heartbeats, and submit work products. Agents are registered in the agent registry: `registry.json` on the orphan branch `agent-registry`, written with sha compare-and-swap by `AgentStore`. A legacy registry issue is imported once and then holds only a pointer.

- **Subagent** — An agent whose `parentAgentId` points to another agent. A subagent has no budget of its own; all budget checks and debits resolve to the root ancestor. A subagent cannot check out tasks independently.

- **Budget owner** — The root agent in the hierarchy. All budget operations walk up the `parentAgentId` chain to find the budget owner.

## Budget Disambiguation

- **Agent budget** (`AgentBudget`) — Per-agent token allowance with enforcement. Has `totalTokens` (ceiling), split counters by provenance, `warningFraction` (0–1 threshold for warnings), `hardStop` (whether to block when exhausted), and optional `resetPeriod`.

- **Prompt limit** — Maximum token count for a single prompt or context window. Managed by `TokenCounter.fitsInLimit` / `truncateToLimit`. Not related to the agent budget.

- **Quality metric (estimated tokens)** — The `estimatedTokens` field on `ContextQualityMetrics`. Tracks how many estimated tokens a context-generation call used. A quality/cost signal, not an enforcement boundary.

## Insights and Contract (6.0)

- **Insight** — A single, deduplicated, ranked statement that something needs a decision: type (closed set), severity, score 0–100, evidence, subject, the roles it is for, and `next` actions. Its id is stable (`type:subjectKind:subjectRef`). Insights recommend; they never act (ADR-014).

- **Attention digest** — One page (default 10, `limit` + `cursor`) of the role-scoped ranking of insights, with a `suppressed` count by type for what was acknowledged, snoozed or below the minimum severity. Near-identical insights of one type are folded into one with a count and the ref of every member, strongest first; its next call is the strongest member's.

- **Agent health** — The one verdict for an agent: `exhausted`, `stale`, `blocked`, `working`, `idle` or `offline` (exactly one, in that precedence). Exhausted follows the budget counters (never the registry status alone); stale is silence past the role's limit in the team policy; every surface that counts agents uses it.

- **Brief** — A read-only, role-oriented computation (milestone health, sprint health, release readiness, status-update draft, sprint plan preview, swarm attention, fleet budget) that answers a decision rather than listing rows.

- **Health verdict** — `on_track | at_risk | off_track | done | unknown`, always paired with a rationale. `unknown` means there was not enough data, never "fine".

- **Next action** — `{tool, args, effect, reason}`: a ready-to-send tool call whose `args` validate against that tool's schema. `effect` is `read`, `write` or `destructive`. Replaces prose `nextActions` (ADR-013).

- **RepoRef** — `{owner, repo}` identifying a GitHub repository (case-insensitive). The **repo allow-list** is a list of `owner/repo` or `owner/*` entries; an empty list allows nothing.

- **Action policy** — `{readOnly, deny[]}`: read-only mode refuses every action whose effect is not `read`; `deny` entries (`tool.action` or `tool.*`) refuse named actions. Persisted with the stale policy (30 minutes default, per-role override) as the ops policy document on the `agent-registry` branch.
