import { z } from "zod";
import { defineAction, defineSpecTool } from "../../shared/spec";
import * as out from "./output";

const projectId = z.string().min(1).describe("Project node ID (PVT_…)");
const sinceDays = z
  .number()
  .int()
  .positive()
  .optional()
  .describe("Look-back window in days (default 30)");

const sprintVelocity = defineAction({
  name: "sprint_velocity",
  effect: "read",
  summary: "Report completed work per recent iteration (velocity) with the average",
  input: z.strictObject({
    projectId,
    lastN: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("How many recent iterations to report (default 6)"),
  }),
  output: out.sprintVelocityOutput,
});

const sprintBurndown = defineAction({
  name: "sprint_burndown",
  effect: "read",
  summary: "Report remaining work per day of an iteration against the ideal line",
  input: z.strictObject({
    projectId,
    sprintId: z
      .string()
      .min(1)
      .optional()
      .describe("Iteration ID (default: the current iteration)"),
  }),
  output: out.sprintBurndownOutput,
});

const cycleTime = defineAction({
  name: "cycle_time",
  effect: "read",
  summary: "Report how long closed items took from start to done (mean, median, p90, min, max)",
  input: z.strictObject({ projectId, sinceDays }),
  output: out.cycleTimeOutput,
});

const throughput = defineAction({
  name: "throughput",
  effect: "read",
  summary: "Report how many items were completed per day, week or month",
  input: z.strictObject({
    projectId,
    sinceDays,
    bucket: z.enum(["day", "week", "month"]).optional().describe("Bucket size (default week)"),
  }),
  output: out.throughputOutput,
});

const projectSummary = defineAction({
  name: "project_summary",
  effect: "read",
  summary:
    "Summarize the project: open / closed items by type, status and field, points, overdue milestones",
  input: z.strictObject({ projectId }),
  output: out.projectSummaryOutput,
});

const milestoneHealth = defineAction({
  name: "milestone_health",
  effect: "read",
  summary:
    "Forecast whether each open milestone (or the one named) lands by its due date, worst first, with the next call to fix it",
  input: z.strictObject({
    projectId,
    milestone: z
      .union([z.number().int().positive(), z.string().min(1)])
      .optional()
      .describe("Milestone number or title; omit to judge every open milestone"),
  }),
  output: out.milestoneHealthOutput,
});

const sprintHealth = defineAction({
  name: "sprint_health",
  effect: "read",
  summary:
    "Judge whether a sprint will land its scope (on track / at risk / off track) with projected spill and the calls to recover",
  input: z.strictObject({
    projectId,
    sprintId: z.string().min(1).optional().describe("Sprint ID (default: the running sprint)"),
  }),
  output: out.sprintHealthOutput,
});

const releaseReadiness = defineAction({
  name: "release_readiness",
  effect: "read",
  summary:
    "Check whether a milestone is ready to release: open issues, unmerged or unreviewed PRs, and the release call when clear",
  input: z.strictObject({
    projectId,
    milestone: z
      .union([z.number().int().positive(), z.string().min(1)])
      .optional()
      .describe(
        "Milestone number or title; omit to judge the nearest-due open milestone that holds open work"
      ),
  }),
  output: out.releaseReadinessOutput,
});

const statusDraft = defineAction({
  name: "status_draft",
  effect: "read",
  summary:
    "Draft a project status update from current milestone and sprint health (preview only, nothing is posted); nextActions[0] posts it with manage_status_updates create",
  input: z.strictObject({ projectId }),
  output: out.statusDraftOutput,
});

const sprintPlanPreview = defineAction({
  name: "sprint_plan_preview",
  effect: "read",
  summary:
    "Propose what fits the next sprint (carry-over first, then ranked ready work) against capacity, with exclusions explained (preview only); nextActions commits it with manage_sprints add_issues",
  input: z.strictObject({
    projectId,
    capacity: z
      .number()
      .positive()
      .optional()
      .describe(
        "Capacity in points (or items when nothing is estimated); default: from recent throughput"
      ),
    sprintId: z
      .string()
      .min(1)
      .optional()
      .describe("Target sprint (default: the next upcoming sprint, else the running one)"),
  }),
  output: out.sprintPlanPreviewOutput,
});

const briefInput = z.strictObject({ projectId });

const execSummary = defineAction({
  name: "exec_summary",
  effect: "read",
  summary:
    "One verdict on the nearest-due release (on track / at risk / off track), what it costs, and the decisions waiting on an executive",
  input: briefInput,
  output: out.execSummaryOutput,
});

const standup = defineAction({
  name: "standup",
  effect: "read",
  summary:
    "What changed since the previous recorded day: shipped, newly blocked, new and resolved risks, work in review, decisions needed",
  input: briefInput,
  output: out.standupOutput,
});

const capacity = defineAction({
  name: "capacity",
  effect: "read",
  summary:
    "Ready work (demand by priority) against idle agents (supply by role), the gaps and work no agent can take",
  input: briefInput,
  output: out.capacityOutput,
});

const assignmentPlan = defineAction({
  name: "assignment_plan",
  effect: "read",
  summary:
    "Dry-run of who would get which ready task and which claims a rebalance would move (nothing is assigned); nextActions applies it",
  input: z.strictObject({
    projectId,
    agentIds: z
      .array(z.string().min(1))
      .optional()
      .describe("Plan for these agents only (default: every idle agent)"),
  }),
  output: out.assignmentPlanOutput,
});

const agentScorecards = defineAction({
  name: "agent_scorecards",
  effect: "read",
  summary:
    "Per-agent delivery over a window: closed items, merged PRs, first-pass rate, rework, token spend and cost per merged PR",
  input: z.strictObject({
    projectId,
    days: z.number().int().positive().optional().describe("Window in days (default 14)"),
  }),
  output: out.agentScorecardsOutput,
});

const trends = defineAction({
  name: "trends",
  effect: "read",
  summary:
    "Daily series of open / closed counts, throughput, cycle time and token spend from recorded history, with deltas over the period",
  input: z.strictObject({
    projectId,
    periodDays: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Period in days to chart and compare (default 7)"),
  }),
  output: out.trendsOutput,
});

const backlogHealth = defineAction({
  name: "backlog_health",
  effect: "read",
  summary:
    "How much backlog work lacks a priority or an estimate, went stale or is attached to nothing, with the top offenders",
  input: briefInput,
  output: out.backlogHealthOutput,
});

const prdFunnel = defineAction({
  name: "prd_funnel",
  effect: "read",
  summary:
    "Each open PRD's stage from drafted to done (tasks generated, materialized, in progress) with its task counts",
  input: briefInput,
  output: out.prdFunnelOutput,
});

const criticalPath = defineAction({
  name: "critical_path",
  effect: "read",
  summary:
    "The longest estimate-weighted chain of open work over blocked-by links and the slack it leaves before the tightest milestone",
  input: briefInput,
  output: out.criticalPathOutput,
});

const bottlenecks = defineAction({
  name: "bottlenecks",
  effect: "read",
  summary:
    "Time in each stage (p50 / p85), the stage where work waits longest and the share of work sent back for rework",
  input: briefInput,
  output: out.bottlenecksOutput,
});

const inflightEtas = defineAction({
  name: "inflight_etas",
  effect: "read",
  summary:
    "Expected finish of each claimed, in-flight task from how long recently closed work took (claim to close), per task and per agent, with the work already past the slow tail",
  input: briefInput,
  output: out.inflightEtasOutput,
});

const policyVsActual = defineAction({
  name: "policy_vs_actual",
  effect: "read",
  summary:
    "The team's limits (WIP per owner, agent silence, review wait, stalled work, claims without a PR, rejection loops, idle PRs) against what is measured now, breached first with the worst offenders",
  input: briefInput,
  output: out.policyVsActualOutput,
});

export const analyticsTool = defineSpecTool("analytics", [
  sprintVelocity,
  sprintBurndown,
  cycleTime,
  throughput,
  projectSummary,
  milestoneHealth,
  sprintHealth,
  releaseReadiness,
  statusDraft,
  sprintPlanPreview,
  execSummary,
  standup,
  capacity,
  assignmentPlan,
  agentScorecards,
  trends,
  backlogHealth,
  prdFunnel,
  criticalPath,
  bottlenecks,
  inflightEtas,
  policyVsActual,
] as const);

export const analyticsSchema = analyticsTool.schema;

export type AnalyticsArgs = z.infer<typeof analyticsSchema>;
