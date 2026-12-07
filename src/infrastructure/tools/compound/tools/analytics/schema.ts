import { z } from "zod";
import { defineAction, defineSpecTool } from "../../shared/spec";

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
});

const cycleTime = defineAction({
  name: "cycle_time",
  effect: "read",
  summary: "Report how long closed items took from start to done (mean, median, p90, min, max)",
  input: z.strictObject({ projectId, sinceDays }),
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
});

const projectSummary = defineAction({
  name: "project_summary",
  effect: "read",
  summary:
    "Summarize the project: open / closed items by type, status and field, points, overdue milestones",
  input: z.strictObject({ projectId }),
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
      .describe("Milestone number or title"),
  }),
});

const statusDraft = defineAction({
  name: "status_draft",
  effect: "read",
  summary:
    "Draft a project status update from current milestone and sprint health (preview only, nothing is posted); nextActions[0] posts it with manage_status_updates create",
  input: z.strictObject({ projectId }),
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
] as const);

export const analyticsSchema = analyticsTool.schema;

export type AnalyticsArgs = z.infer<typeof analyticsSchema>;
