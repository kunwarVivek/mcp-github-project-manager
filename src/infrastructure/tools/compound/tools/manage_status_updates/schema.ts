import { z } from "zod";
import { cursorSchema } from "../../shared/fragments";

export const manageStatusUpdatesSchema = z
  .object({
    action: z.enum(["create", "list", "get"]).describe("The status update operation to perform"),
    cursor: cursorSchema,
    // Common
    projectId: z.string().optional(),
    // Create
    body: z.string().optional(),
    status: z.enum(["ON_TRACK", "AT_RISK", "OFF_TRACK", "COMPLETE", "INACTIVE"]).optional(),
    startDate: z.string().optional(),
    targetDate: z.string().optional(),
    // List
    first: z.number().optional(),
    after: z.string().optional(),
    // Get
    statusUpdateId: z.string().optional(),
  })
  .describe("Manage Project Status Updates — create, list, and get status updates");

export type ManageStatusUpdatesArgs = z.infer<typeof manageStatusUpdatesSchema>;
