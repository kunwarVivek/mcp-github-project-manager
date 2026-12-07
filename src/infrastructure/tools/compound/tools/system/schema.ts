import { z } from "zod";

export const systemSchema = z
  .object({
    action: z
      .enum(["health_check", "setup_project_fields"])
      .describe("The system operation to perform"),
    // setup_project_fields
    projectId: z.string().optional(),
  })
  .describe("System — health check and project field setup");

export type SystemArgs = z.infer<typeof systemSchema>;
