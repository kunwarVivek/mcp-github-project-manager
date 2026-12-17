# ADR-023: github.com only, native issue features required

**Status:** Accepted
**Date:** 2026-12-16
**Deciders:** Vivek

## Context

The platform emulated three GitHub features with labels so it could run on deployments whose GraphQL schema did not know them: `blocked-by:#N` labels for dependencies, `type:x` labels for issue types, and a plain-field fallback when `blockedBy` / `issueType` were missing. The emulation was triggered by sniffing GraphQL validation-error text (`isMissingNativeCapability`).

The emulation had real costs. Issue types were read from `Organization.issueTypes`, which is empty for user-owned repositories, so every type set on a personal repository silently became a `type:x` label. A schema error anywhere in an issue read silently degraded the answer instead of failing. Reads and writes had two code paths that could disagree.

- GitHub Enterprise Server is out of scope (see `docs/CONFIGURATION.md`: only `github.com`).
- Issue dependencies, sub-issues and issue types are generally available on github.com for organization and user owners ([managing issue types](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/managing-issue-types); [changelog 2026-11-11: issue types and fields are available for personal accounts](https://blog.github.com/changelog/2026-11-11-issue-types-and-fields-are-available-for-personal-accounts/)).
- `repository(owner, name) { issueTypes(first: 100) }` returns the catalogue for both owner kinds (verified live on a user-owned repository: Task, Bug, Feature).

## Decision

Native only, read and write:

- `Issue.blockedBy` / `Issue.blocking`, `addBlockedBy` / `removeBlockedBy`, `Issue.issueType` and `updateIssueIssueType` are the only implementation. The label emulations, the `source: "label"` edge variant (the `source` field is gone), `withNativeFallback`, the `listBlocking` scan over all issues and the label parsing helpers are deleted.
- The issue type catalogue is read from `Repository.issueTypes`.
- Setting an unknown type is refused before anything is written: `UnknownIssueTypeError` lists the available types and maps to `UNKNOWN_ISSUE_TYPE` (next action `list_issue_types`) on `manage_issues.update` and on `create`, where the type is resolved against the catalogue before the issue is created. `ISSUE_TYPE_NOT_SET` on `create` is a type write that fails once the issue exists (the issue is in `data`; the caller does not create it again). No `type:x` label is ever written.
- A GraphQL schema error is an error: it surfaces to the caller.

## Consequences

- One code path per feature; a failure is visible instead of degrading.
- Boards wired up with `blocked-by:#N` or `type:x` labels are no longer read as edges or types; there is no legacy data to migrate (7.0.0 is greenfield).
- GitHub Enterprise Server hosts that lack these fields are unsupported, which they already were.
- `ClaimableWork` container detection reads the native type (`Issue.issueType`); a plain `epic` / `prd` label is still honoured there until the checkout path stops passing labels.
