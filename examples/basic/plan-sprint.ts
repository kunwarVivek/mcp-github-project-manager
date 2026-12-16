/**
 * Basic Example: Plan a Sprint
 *
 * Plans a two-week sprint for existing issues with `manage_sprints` `plan`.
 *
 * Prerequisites:
 * 1. `pnpm run build`
 * 2. GITHUB_OWNER / GITHUB_REPO set, and a GitHub credential the server can resolve
 * 3. A project with an iteration field (see `manage_sprints` `get_config`) and existing issues
 *
 * Usage: PROJECT_ID=PVT_… ISSUE_NUMBERS=1,2,3 pnpm exec tsx examples/basic/plan-sprint.ts
 */

import dotenv from "dotenv";
import { type Json, requireEnv, runExample } from "./mcp-session.js";

dotenv.config();
requireEnv("GITHUB_OWNER", "GITHUB_REPO", "PROJECT_ID");

await runExample("plan-sprint-example", async (session) => {
  console.log("Planning a sprint...");

  const startDate = new Date();
  const endDate = new Date();
  endDate.setDate(startDate.getDate() + 14);

  const outcome = await session.call("manage_sprints", {
    action: "plan",
    projectId: process.env.PROJECT_ID,
    sprint: {
      title: "Sprint 1: Project Setup",
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
      goals: ["Complete initial project setup", "Implement core functionality"],
    },
    issueIds: (process.env.ISSUE_NUMBERS ?? "1,2,3").split(",").map((n) => n.trim()),
  });
  const sprint = outcome.data as Json;

  console.log("Sprint planned successfully!");
  console.log("Sprint ID:", sprint.id, "(pass it to track-progress.ts as SPRINT_ID)");
  console.log("Sprint Title:", sprint.title);
  console.log("Issues:", sprint.issues);
  console.log("\nDetailed Information:");
  console.log(JSON.stringify(sprint, null, 2));
});
