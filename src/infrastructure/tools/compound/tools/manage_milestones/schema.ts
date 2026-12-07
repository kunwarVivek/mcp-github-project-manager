import { z } from "zod";
import { idempotencyKeySchema } from "../../shared/fragments";

export const manageMilestonesSchema = z
  .object({
    action: z
      .enum(["create", "list", "update", "delete", "get_metrics", "get_overdue", "get_upcoming"])
      .describe("The milestone operation to perform"),
    idempotencyKey: idempotencyKeySchema,
    // Common
    milestoneId: z.string().optional(),
    // Create / Update
    title: z.string().optional(),
    description: z.string().optional(),
    dueDate: z.string().optional().nullable(),
    state: z.enum(["open", "closed"]).optional(),
    // List
    status: z.enum(["open", "closed", "all"]).optional(),
    sort: z.enum(["due_date", "title", "created_at"]).optional(),
    direction: z.enum(["asc", "desc"]).optional(),
    // Metrics
    includeIssues: z.boolean().optional(),
    // Overdue / Upcoming
    limit: z.number().optional(),
    daysAhead: z.number().optional(),
  })
  .describe("Manage GitHub Milestones — CRUD, metrics, overdue and upcoming tracking");

export type ManageMilestonesArgs = z.infer<typeof manageMilestonesSchema>;
