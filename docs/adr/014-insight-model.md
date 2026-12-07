# ADR-014: Insight model

**Status:** Accepted
**Date:** 2026-12-07
**Deciders:** Vivek

## Context

The platform collects rich signals (heartbeats, claims, budgets, velocity, dependencies, review latency) but every dashboard action returns counts or raw rows. Roles that need to decide (PM, engineering manager, executive, orchestrator, worker, reviewer) must scan and correlate themselves, and the only forward-looking text is hand-written prose. Agent lifecycle events are published but reach no consumer.

## Decision

Introduce one concept, the **Insight** (`src/domain/insights/`): a single, deduplicated, ranked statement that something needs a decision, why, and the exact call that handles it.

- **Closed type set** (22 types in five families: delivery risk, flow blockers, agent health, review/quality, platform). Adding a type means adding a detector, a family mapping and a test; the schema rejects a family that does not match the type.
- **Stable id** from `type:subjectKind:subjectRef` (lower-cased), independent of score, wording and time — the key for dedupe, ack, snooze and first-seen.
- **Deterministic scoring**: `score = 100 · impact · urgency · confidence` (each clamped to [0,1]); bands critical ≥ 75, high ≥ 50, medium ≥ 25 are configurable. No model in the core, so a score is explainable from its `evidence`.
- **Recommend-only.** Every insight carries ≥ 1 `NextAction` (ADR-013) and nothing acts automatically. Each action's `effect` lets read-only policy and approval prompts apply.
- **Root-cause grouping**: insights of the same type whose subjects share a root cause (a blocker chain) collapse into one insight on the root, keeping the rest as `relatedSubjects`; score is the group maximum.
- **Attention digest**: per role, top-K (default 10) ranked, with `suppressed {count, byType}` so nothing is hidden silently.
- **Ack / snooze + first-seen** persist as `InsightStateDocument` JSON on the `agent-registry` orphan branch with sha compare-and-swap (same mechanism as the agent registry; no new store). A snoozed or acknowledged insight resurfaces if its score rises by 20; state for resolved insights and expired snoozes is pruned.
- **One stale threshold** (30 minutes default) with per-agent-role override (`StalePolicy`), stored with the action policy and repo allow-list in `OpsPolicyDocument` on the same branch.
- Briefs (`src/domain/briefs/`) — `HealthVerdict` (`on_track | at_risk | off_track | done | unknown`, always with a rationale), milestone/sprint health, release readiness, status-update draft, sprint plan preview, swarm attention, fleet budget — are the pure computations behind the role views.

## Consequences

### Positive
- One ranked, explained, actionable list per role instead of N dashboards; unit-testable pure detectors and scoring.
- Noise control (ack, snooze, dedupe, grouping) is part of the model.

### Negative
- Detectors need a shared bounded snapshot read to be cheap; building it is service-layer work outside this ADR.
- State on the registry branch adds write contention; CAS retries bound it.

### Trade-offs
- Recommend-only forgoes automatic remediation; a later `auto` mode would need a per-type policy and an audit entry.
- Simple threshold-based forecasts (throughput projection) over statistical models: cheaper and explainable, less precise.
