# ADR-005: Rich domain entities

**Status:** Superseded (2026-12-17) — the entity classes were removed; their rules live in domain functions.
**Date:** 2026-11-02
**Deciders:** Vivek

## Context

The domain layer (`src/domain/`) started as plain interfaces and zod schemas; every invariant ("a milestone cannot close below its minimum progress", "a draft pull request cannot merge", "a sprint cannot exceed its issue cap") lived in whichever service happened to need it, and was re-implemented or forgotten elsewhere.

## Original decision (2026-11-02)

Domain entities carry behavior: `IssueEntity`, `MilestoneEntity`, `SprintEntity`, `ProjectEntity` and `PullRequestEntity` in `src/domain/entities/`, each `implements` its plain interface, with `fromData()` / `create()` / `toData()` / `clone()`.

## Why it was superseded (2026-12-17)

The entities were never the way rules were enforced. Services and tool results always used the plain interfaces, and the entity classes had almost no production callers: they were a second representation of every concept that only tests exercised. The rules that matter moved to the place where they are used, as plain functions over the plain shapes:

- the merge predicate is `src/domain/pull-requests/mergeability.ts`, shared by insights, the release-readiness brief and the `manage_prs` merge preview;
- the sprint cap and issue-membership checks run where a sprint is loaded and planned (`SprintPlanningService`, `GitHubSprintRepository`);
- the milestone progress check runs where a milestone is closed (`MilestoneService`);
- computed metrics stay value objects (`src/domain/value-objects/`: `SprintMetrics`, `MilestoneMetrics`).

`src/domain/entities/` and its tests were deleted in the 7.0.0 cleanup (bead jtw.18), with no aliases.

## Decision now

The domain layer is types, zod schemas, errors, events, value objects and pure functions. A business rule is a pure function in `src/domain/` (or next to the service that owns the data), tested directly; there is no entity class layer. The domain layer still imports nothing from `services/` or `infrastructure/`.

## Consequences

- One representation per concept; no `implements` clauses to keep in step.
- A rule is enforced only where its function is called, so a new write path must call the rule's function (the merge predicate is the model).
