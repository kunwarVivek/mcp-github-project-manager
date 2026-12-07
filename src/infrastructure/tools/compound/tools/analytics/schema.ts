import { z } from "zod";

export const analyticsSchema = z
  .object({
    action: z
      .enum(["sprint_velocity", "sprint_burndown", "cycle_time", "throughput", "project_summary"])
      .describe("The analytics report to produce"),
    projectId: z.string().optional().describe("Project node ID (required)"),
    lastN: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("sprint_velocity: how many recent iterations to report (default 6)"),
    sprintId: z
      .string()
      .optional()
      .describe("sprint_burndown: iteration ID (default: the current iteration)"),
    sinceDays: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("cycle_time / throughput: look-back window in days (default 30)"),
    bucket: z
      .enum(["day", "week", "month"])
      .optional()
      .describe("throughput: bucket size (default week)"),
  })
  .describe("Analytics — sprint velocity and burndown, cycle time, throughput, project summary");

export type AnalyticsArgs = z.infer<typeof analyticsSchema>;
