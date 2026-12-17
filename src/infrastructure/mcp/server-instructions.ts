/**
 * What the server tells every client at `initialize` (MCP `instructions`): what it
 * is, where each role starts, and the conventions every response follows. Keep it
 * short; per-action detail belongs to `discover_tools`. A test checks that every
 * `tool.action` named here exists.
 */
const LINES = [
  "github-project-manager: GitHub Projects v2 as the durable data layer for agentic development: issues, PRs, milestones, sprints, an agent registry with task claims and budgets, AI planning and analytics. Every tool takes an `action`.",
  "",
  "Where to start",
  "- Any role: `insights.list` with your role (exec, pm, em, orchestrator, worker, reviewer) returns what needs attention, ranked, each with the exact next call. Pass projectId, or the server's PROJECT_ID is used. A worker passes its own `agentId` to see only what concerns it; `ack` and `snooze` take your `role` and hide the insight for that role only.",
  "- Workers and reviewers: `agent_work.register`, resume with `agent_work.get_my_state`, then `agent_work.checkout_task`; send `agent_work.heartbeat` while you hold a task.",
  "- Managers: the `analytics` tool for velocity, burndown and project summaries; `discover_tools` lists every tool with its actions; ask it for a `domain`, `tool` or `action` to get effects and parameters.",
  "- Something wrong: `system.doctor` names the problem and the fix, `system.policy` shows read-only and deny-list limits, `system.audit_query` shows who changed what.",
  "",
  "Conventions",
  "- Lists take `limit`, `cursor`, `view`. Pass `pageInfo.nextCursor` back as `cursor` until `hasMore` is false. `truncated: true` means something was cut; otherwise the list is complete. `view: summary` is the default, `detail` returns full entities.",
  "- Writes return `{ok, code?, data, failures?, nextActions}`. `ok: false` with a `code` is a refusal (isError); a batch lists one failure per target. `nextActions` are calls you can send as they are.",
  "- Bulk and destructive actions that list `dryRun` in their parameters preview with `dryRun: true`; read the preview, then repeat without it. Never apply what you have not previewed.",
  '- A task id is a GitHub issue number as a digit string, for example "42". Other forms are rejected with the expected format.',
  "- An unknown or missing parameter is rejected with the valid ones listed: fix the call instead of retrying it unchanged.",
  "- Long bulk writes report `notifications/progress` when your request has `_meta.progressToken`; set `resetTimeoutOnProgress` so a serial write is not cut off by your request timeout.",
  "- In read-only mode every write answers PolicyDenied; `system.policy` says why and how to change it.",
] as const;

export const SERVER_INSTRUCTIONS: string = LINES.join("\n");
