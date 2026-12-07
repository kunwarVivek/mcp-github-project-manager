import { z } from "zod";

export const manageIterationsSchema = z
  .object({
    action: z
      .enum(["get_config", "get_current", "get_items", "get_by_date", "assign_items"])
      .describe("The iteration operation to perform"),
    // Common
    projectId: z.string().optional(),
    fieldName: z.string().optional(),
    // Get items / Assign items
    iterationId: z.string().optional(),
    limit: z.number().optional(),
    // Get by date
    date: z.string().optional(),
    // Assign items
    itemIds: z.array(z.string()).optional(),
  })
  .describe("Manage Project Iterations — configuration, current iteration, items, and assignment");

export type ManageIterationsArgs = z.infer<typeof manageIterationsSchema>;
