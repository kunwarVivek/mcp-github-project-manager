# GitHub Copilot coding agent as a worker

Hand an issue to the GitHub Copilot coding agent from the same control plane that
manages your other agents. The pool, insights and dashboard see Copilot's work like
any other claim; Copilot's pull request comes back as a work product and moves the
task through review and completion.

> **Not verified live.** This integration was written from GitHub's documentation
> (["Using Copilot cloud agent via the API"](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/use-cloud-agent-via-the-api),
> public preview) and tested against a fake GitHub boundary. No Copilot Business or
> Enterprise plan was available to run it against the real service. Try it on a
> throwaway repository first; the GraphQL fields below are the ones to check if a call
> is refused.

## Requirements

- A **Copilot plan with the coding agent enabled** for the repository (Copilot
  Business or Enterprise: an organization owner must enable the agent; Pro/Pro+ for
  personal repositories).
- A **user token**: a personal access token (fine-grained: read on metadata, read and
  write on actions, contents, issues and pull requests; classic: `repo`), an OAuth
  token, or a GitHub App user-to-server token. **Installation tokens
  (server-to-server) cannot assign Copilot.**
- `COPILOT_AGENT_ENABLED=true`. Off by default; when off, both actions refuse with
  `COPILOT_DISABLED` and nothing is read or written.
- A project board with the agent fields (`agent_manage setup_fields`) if you pass
  `projectId`, because the claim is a normal board claim.

## Actions (`agent_manage`)

| Action | Effect | What it does |
|--------|--------|--------------|
| `delegate_to_copilot` | write | Checks Copilot is assignable, claims the issue for the synthetic agent `copilot-<n>`, assigns the issue to `copilot-swe-agent`. On an issue already delegated it **syncs** instead (see below). `dryRun` checks availability and writes nothing. |
| `copilot_status` | read | The phase, the linked pull request and the change a sync would make. Writes nothing. |

Parameters: `taskId` (the issue number as a digit string, e.g. `"42"`); on delegate
also `projectId`, `baseRef`, `customInstructions`, `dryRun`.

### Flow

1. `delegate_to_copilot {taskId: "42", projectId}`
   - Queries `repository.suggestedActors(capabilities: [CAN_BE_ASSIGNED])`. No
     `copilot-swe-agent` there means the plan, organization policy or token does not
     allow it: `COPILOT_UNAVAILABLE` with the reason, **nothing claimed, nothing
     assigned**.
   - Claims the issue in the pool for `copilot-42`. A conflicting claim refuses
     (`CLAIM_CONFLICT`, `ISSUE_NOT_IN_PROJECT`, ...) before anything is assigned.
   - Assigns the bot with `addAssigneesToAssignable` (other assignees stay), sending
     the `GraphQL-Features: coding_agent_model_selection` header and an
     `agentAssignment` (`targetRepositoryId`, optional `baseRef`,
     `customInstructions`). If the assignment fails the claim is released
     (`ASSIGN_FAILED`); if the release fails too, `failures` says so.
2. Copilot works and opens a pull request (draft first).
3. `copilot_status {taskId: "42"}` shows the phase; `delegate_to_copilot` again
   applies it.

### Phases and what a sync does

| Phase | Meaning | Sync |
|-------|---------|------|
| `assigned` | Assigned, no PR yet | nothing |
| `working` | Draft PR open | records the PR as a work product |
| `ready_for_review` | PR open, not draft | records the PR, submits the task for review (the review queue picks it up) |
| `merged` | PR merged | records the PR, completes the task (closes the issue, clears the claim), removes the synthetic agent |
| `closed` | PR closed unmerged | releases the claim back to the pool, removes the synthetic agent |

The PR is found through the issue's `closedByPullRequestsReferences` and
cross-reference timeline, restricted to pull requests authored by the Copilot bot;
the highest-numbered one wins. The work product (id `copilot-pr-<n>`) is recorded once
per PR. A failed step is a `failures` entry (`COPILOT_SYNC_PARTIAL`) and leaves the
claim in place, so the next sync retries it.

## Webhook-driven sync

With `COPILOT_AGENT_ENABLED=true` and `WEBHOOK_SECRET` set, a signed `pull_request`
webhook (`opened`, `ready_for_review`, `closed`) authored by the Copilot bot syncs the
issues its body closes (`Fixes #42`) with no one calling `delegate_to_copilot`. Add the
`pull_request` event to the repository webhook ([deployment.md](../deployment.md#http-surfaces)).
Pull requests from other authors or repositories, and PRs that link no issue, are
ignored; a failed sync is logged and the next delivery or manual sync retries it.

## Design decisions

- **One synthetic agent per issue** (`copilot-<n>`, runtime `custom`, metadata
  `external: "copilot"`), not a single `copilot` agent: an agent holds one task and
  Copilot works many issues at once. The record is removed when the task completes
  or is released, so the registry does not accumulate dead entries.
- **`copilot_status` is a pure read**, so `MCP_READ_ONLY` allows it. The write that
  follows a status (record PR, move the task) is `delegate_to_copilot` on the same
  issue; `copilot_status` offers it as a next action when a change is due.
- **No heartbeat.** Copilot never beats, so the claim's registry record carries no
  heartbeat and the auto-reclaim sweep ignores it (otherwise it would free the
  claim 30 minutes in while Copilot is still working). External workers are exempt
  from staleness everywhere (`get_activity`, `get_swarm_status`, attention, insights,
  registry cleanup, reclaim) and are skipped by `smart_assign`: their liveness is the
  pull request, not a heartbeat.
- **Claim first, assign second**, so a task another agent already holds is never
  handed to Copilot as well.

## Not covered

- Without a webhook, sync is manual (`copilot_status` / `delegate_to_copilot`).
- `filesChanged` and test results are not copied onto the work product; the PR link
  is.
- Re-delegating an issue whose PR was closed: Copilot stays assigned on GitHub;
  unassign it there first if it does not start a new run.
