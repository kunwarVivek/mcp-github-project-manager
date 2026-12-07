# ADR-013: Response contract v2

**Status:** Accepted
**Date:** 2026-12-07
**Deciders:** Vivek

## Context

Tool results grew five list shapes (bare arrays, raw GitHub wrappers, `{items, nextCursor}`, `{workflows}`, `{events, count}`), three page-size vocabularies (`limit`, `perPage`, `first`), prose-only `nextActions`, and `{success:false, message}` results that the dispatcher never marked `isError`. A caller could not write one "next page / is this everything / what do I do now" routine, and silent truncation (`first: 100` with no cursor) returned wrong answers that looked right. The server is greenfield, so a breaking change costs less than carrying both shapes.

## Decision

The domain defines the contract (`src/domain/contract/`); the compound layer applies it. Breaking, with a `schemaVersion` bump.

- **`ListResult<T>`** — every list action returns `{items, total?, pageInfo {nextCursor?, hasMore}, truncated, view}`. `limit` + opaque `cursor` is the only paging vocabulary (REST `page` is encoded into the cursor). `truncated` means a cap cut the result; `hasMore` means more pages exist. Invariants (cursor implies `hasMore`; `total >= items.length`; a result with `total > items.length` cannot claim to be complete) are enforced by `listResultSchema` and `makeListResult`.
- **`view: "summary" | "detail"`** — lists default to `summary` (curated projections, no bodies, no raw REST objects); `detail` returns full entities.
- **`NextAction` / `ToolCall`** — `{tool, args, effect: read|write|destructive, reason}`. `args` must validate against the target tool's schema; a test iterates produced actions and `safeParse`s them. `effect` feeds the action policy (read-only mode) and approval prompts. Prose `nextActions` are removed.
- **`ActionOutcome<T>`** — `{ok, code?, state?, data?, failures?, nextActions}` for mutating and stateful actions. `ok:false` always has a stable `code` and the dispatcher maps it to `isError`; `ok:true` has none. A batch with any failed target is `ok:false` with one `{target, reason}` per failure (`batchOutcome`) — never a silent partial success.
- Errors keep ADR-007's contract; this ADR adds typed `code`s and `nextActions` for expected business outcomes (no task available, not owner, budget exhausted).

## Consequences

### Positive
- One pagination/completeness routine for every client; no silent truncation.
- Recommendations are executable, and policy can reason about their effect.
- Summary-by-default cuts tokens spent per list call.

### Negative
- Breaking for every consumer that read bare arrays or `description` from a list; docs, snapshot fixture and tool-surface files move together.

### Trade-offs
- Cursors are opaque, so callers cannot jump to a page; in exchange REST and GraphQL actions share one mechanism.
