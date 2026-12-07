import { z } from "zod";

export const manageEventsSchema = z
  .object({
    action: z
      .enum(["subscribe", "get_recent", "replay"])
      .describe("The event operation to perform"),
    // Subscribe
    clientId: z.string().optional(),
    filters: z
      .array(
        z.object({
          resourceType: z.enum(["PROJECT", "MILESTONE", "ISSUE", "SPRINT"]).optional(),
          eventType: z.enum(["created", "updated", "deleted", "closed", "reopened"]).optional(),
          resourceId: z.string().optional(),
          source: z.enum(["github", "api"]).optional(),
          tags: z.array(z.string()).optional(),
        })
      )
      .optional(),
    transport: z.enum(["sse", "webhook", "internal"]).optional(),
    endpoint: z.string().optional(),
    expiresAt: z.string().optional(),
    // Get recent / Replay
    resourceType: z.enum(["PROJECT", "MILESTONE", "ISSUE", "SPRINT"]).optional(),
    resourceId: z.string().optional(),
    eventType: z.enum(["created", "updated", "deleted", "closed", "reopened"]).optional(),
    limit: z.number().optional(),
    // Replay
    fromTimestamp: z.string().optional(),
    toTimestamp: z.string().optional(),
  })
  .describe("Manage Events — subscribe, get recent events, and replay event history");

export type ManageEventsArgs = z.infer<typeof manageEventsSchema>;
