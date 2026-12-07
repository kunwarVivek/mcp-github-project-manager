import { z } from "zod";
import { idempotencyKeySchema } from "../../shared/fragments";

export const manageSprintsSchema = z
  .object({
    action: z
      .enum([
        "create",
        "list",
        "get_current",
        "update",
        "add_issues",
        "remove_issues",
        "get_metrics",
        "plan",
        "delete",
      ])
      .describe("The sprint operation to perform"),
    idempotencyKey: idempotencyKeySchema,
    confirm: z
      .boolean()
      .optional()
      .describe(
        "delete: must be true. Deleting a sprint removes the iteration from its project and clears it from every assigned item; it cannot be undone"
      ),
    // Common
    sprintId: z.string().optional(),
    projectId: z
      .string()
      .optional()
      .describe(
        "Project ID (required for EVERY sprint action — a sprint is an iteration of this project's iteration field)"
      ),
    // Create
    title: z.string().optional(),
    description: z.string().optional(),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    issueIds: z.array(z.string()).optional(),
    // List
    status: z.enum(["planned", "active", "completed", "all"]).optional(),
    // Get current
    includeIssues: z.boolean().optional(),
    // Plan
    sprint: z
      .object({
        title: z.string(),
        startDate: z.string(),
        endDate: z.string(),
        goals: z.array(z.string()),
      })
      .optional(),
  })
  .describe("Manage Sprints — create, update, plan, add/remove issues, and metrics");

export type ManageSprintsArgs = z.infer<typeof manageSprintsSchema>;
