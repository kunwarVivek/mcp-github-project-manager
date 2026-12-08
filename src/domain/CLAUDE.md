# src/domain — domain model

Pure model: types, zod schemas, errors, events, rich entities (ADR-005).

- **Import nothing** from `services/` or `infrastructure/`. No I/O, no Octokit,
  no env reads. No lint rule enforces this — you must.
- Entities (`entities/`: `IssueEntity`, `MilestoneEntity`, `SprintEntity`,
  `ProjectEntity`, `PullRequestEntity`) hold invariants and state transitions
  (`close`, `merge`, `addIssue`, `moveIssueTo`, …). Put a new business rule on
  the entity, not in the service that needs it first.
- Entity conventions: `fromData()` (wrap plain shape), `create()` (new),
  `toData()` (back to plain), `clone()`. Each entity `implements` its plain
  interface, so the compiler keeps the two shapes in step. Thresholds and caps
  go in a `*EntityConfig` with defaults.
- Services and tool results return the **plain interfaces** (cheap MCP
  serialization). A caller wraps with `XEntity.fromData(x)` only where an
  invariant matters.
- Domain events: `events/` (`DomainEvent`, `DomainEventBus`, `AgentEvents`).
- Terms (metered vs reported tokens, budget owner, subagent): `/CONTEXT.md`.
- Tests: `src/__tests__/unit/domain/` (entities in `unit/domain/entities/`).
