/**
 * Basic Example: Track Sprint Progress
 *
 * Reads a sprint's progress with `manage_sprints` `get_metrics`.
 *
 * Prerequisites:
 * 1. `pnpm run build`
 * 2. GITHUB_OWNER / GITHUB_REPO set, and a GitHub credential the server can resolve
 * 3. A sprint (run plan-sprint.ts first; `manage_sprints` `list` shows the ids)
 *
 * Usage: PROJECT_ID=PVT_… SPRINT_ID=<iteration id> pnpm exec tsx examples/basic/track-progress.ts
 */

import dotenv from "dotenv";
import { requireEnv, runExample } from "./mcp-session.js";

dotenv.config();
requireEnv("GITHUB_OWNER", "GITHUB_REPO", "PROJECT_ID", "SPRINT_ID");

await runExample("track-progress-example", async (session) => {
  console.log("Tracking sprint progress...");

  const metrics = await session.call("manage_sprints", {
    action: "get_metrics",
    projectId: process.env.PROJECT_ID,
    sprintId: process.env.SPRINT_ID,
    includeIssues: false,
  });

  console.log("Sprint Title:", metrics.title);
  console.log("Sprint Status:", metrics.status);
  console.log("Start Date:", new Date(String(metrics.startDate)).toLocaleDateString());
  console.log("End Date:", new Date(String(metrics.endDate)).toLocaleDateString());
  console.log("Days Remaining:", metrics.daysRemaining ?? "n/a");
  console.log("Progress:", `${metrics.completionPercentage}%`);
  console.log("Total Issues:", metrics.totalIssues);
  console.log("Completed Issues:", metrics.completedIssues);
  console.log("\nDetailed Information:");
  console.log(JSON.stringify(metrics, null, 2));
});
