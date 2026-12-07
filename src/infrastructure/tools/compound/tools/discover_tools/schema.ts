import { z } from "zod";

export const discoverToolsSchema = z
  .object({
    domain: z
      .enum([
        "projects",
        "issues",
        "pull_requests",
        "milestones",
        "sprints",
        "labels",
        "automation",
        "iterations",
        "events",
        "status_updates",
        "analytics",
        "ai_generation",
        "ai_analysis",
        "ai_planning",
        "agents",
        "system",
      ])
      .optional()
      .describe("Filter tools by domain"),
    query: z.string().optional().describe("Free-text search across tool names and descriptions"),
  })
  .describe("Discover available tool actions by domain or search query");

export type DiscoverToolsArgs = z.infer<typeof discoverToolsSchema>;
