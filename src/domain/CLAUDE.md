# src/domain — domain model

Pure model: types, zod schemas, errors, events, value objects, rule functions.

- **Import nothing** from `services/` or `infrastructure/`. No I/O, no Octokit,
  no env reads. No lint rule enforces this — you must.
- No entity classes (ADR-005, superseded 2026-12-17). A business rule is a pure
  function over the plain interfaces, next to the data it judges, and tested
  directly: `pull-requests/mergeability.ts` is the model (one merge predicate
  for insights, briefs and the merge preview). Computed metrics are value
  objects in `value-objects/`.
- Domain events: `events/` (`DomainEvent` base, `DomainEventBus`, `AgentEvents`,
  `PoolEvents`). Subscribe by type name (`subscribeByNameAsync`) or to all.
- One shape per name: a zod-inferred type in `task-context-schemas.ts` is the
  only definition of `TaskExecutionContext`, `ContextualReferences`,
  `ImplementationGuidance` and `EnhancedAcceptanceCriteria`; do not restate it
  as an interface in `traceability-types.ts`.
- Terms (metered vs reported tokens, budget owner, subagent): `/CONTEXT.md`.
- Tests: `src/__tests__/unit/domain/`.
