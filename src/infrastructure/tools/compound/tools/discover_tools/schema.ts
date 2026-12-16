import { z } from "zod";

/**
 * What `discover_tools` returns: a map of domains, or one tool, action or search result.
 * The shapes differ per query and are catalog data, so the contract is "an object".
 */
export const discoverToolsOutputSchema = z.record(z.string(), z.unknown());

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
        "events",
        "status_updates",
        "analytics",
        "ai_generation",
        "ai_analysis",
        "ai_planning",
        "agents",
        "system",
        "insights",
        "branches",
        "releases",
        "workflows",
      ])
      .optional()
      .describe("Show one domain in full: every action with its effect, summary and parameters"),
    tool: z
      .string()
      .min(1)
      .optional()
      .describe("Show one tool (e.g. manage_issues) in full, by its tool name"),
    action: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Show one action in full (effect, summary, required and optional parameters); combine with domain or tool when several tools share the action name"
      ),
    query: z.string().optional().describe("Free-text search across tool names and descriptions"),
  })
  .describe(
    "Discover tools. With no arguments: every domain with its tool, one-line summary and action names. Narrow with domain, tool or action for the full detail, or query to search."
  );

export type DiscoverToolsArgs = z.infer<typeof discoverToolsSchema>;
