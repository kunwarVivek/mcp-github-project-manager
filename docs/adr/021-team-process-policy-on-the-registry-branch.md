# ADR-021: Team process policy on the registry branch

**Status:** Accepted
**Date:** 2026-12-07
**Deciders:** Vivek

## Context

The stale-agent threshold, the per-role overrides and the work-loop gates (review required, linked PR required) were constants in code or environment variables. A team could not tune its own process without redeploying, and different consumers (briefs, insight detectors, the reclaim sweep, the dashboard) each carried their own copy of the number, so they could disagree.

## Decision

- One document, `ops/policy.json`, on the `agent-registry` orphan branch: `{version, updatedAt, stale: {defaultMinutes, perRole}, workLoop: {requireReview, requireLinkedPr}}` (`src/domain/policy.ts`). It is written through the Contents API with sha compare-and-swap, the same discipline as `registry.json` and `insights/state.json`. A missing file means the defaults (30 minutes, review and linked PR required); a corrupt file fails closed and is never overwritten.
- `OpsPolicyStore` (`src/infrastructure/agent/`) implements `OpsPolicyProvider`. Reads are cached in the process for 15 seconds; `update` invalidates the cache, so a change made through this server is seen at once, and a change made by another instance within the TTL.
- `system.update_policy` is the only writer: a validated partial patch (`stale.defaultMinutes`, `stale.perRole` merged by role with `null` removing an override, `workLoop.*`). The patch is re-applied to the freshly read document on every compare-and-swap retry, so concurrent updates of different fields both survive. `system.policy` returns the stored document next to the environment's operator settings.
- Operator security (`MCP_READ_ONLY`, `MCP_DENY_ACTIONS`, the repository allow-list) stays in the environment: a caller of the tool surface must never be able to widen what the operator restricted.
- Briefs, insight detectors and the dashboard's agent view read the stale threshold from the provider instead of a built-in constant.

## Consequences

- Changing the policy needs `contents: write` on the registry branch, like every other registry write, and is audited like any `write` action.
- Policy changes are commits on `agent-registry`; its history is the policy's audit trail.
- Two servers on the same repository may differ for up to the cache TTL after an update.
