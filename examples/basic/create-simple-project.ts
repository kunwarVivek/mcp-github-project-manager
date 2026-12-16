/**
 * Basic Example: Create a Simple Project
 *
 * Creates a project, a milestone and two issues through the public tools
 * (`manage_project`, `manage_milestones`, `manage_issues`) of this server.
 *
 * Prerequisites:
 * 1. `pnpm run build`
 * 2. GITHUB_OWNER / GITHUB_REPO set, and a GitHub credential the server can resolve
 *
 * Usage: pnpm exec tsx examples/basic/create-simple-project.ts
 */

import dotenv from "dotenv";
import { type Json, requireEnv, runExample } from "./mcp-session.js";

dotenv.config();
requireEnv("GITHUB_OWNER", "GITHUB_REPO");

await runExample("create-simple-project-example", async (session) => {
  console.log("Creating a simple project...");

  const project = (
    await session.call("manage_project", {
      action: "create",
      title: "Sample Project",
      visibility: "private",
    })
  ).data as Json;

  const milestone = (
    await session.call("manage_milestones", {
      action: "create",
      title: "Initial Release",
      description: "First version of the product",
      dueDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    })
  ).data as Json;

  const issues: Json[] = [];
  for (const [title, description] of [
    ["Setup project structure", "Create initial project structure and configuration"],
    ["Implement core functionality", "Develop the core features of the application"],
  ]) {
    const issue = await session.call("manage_issues", {
      action: "create",
      title,
      description,
      milestoneId: milestone.id,
    });
    issues.push(issue.data as Json);
  }

  console.log("Project created successfully!");
  console.log("Project ID:", project.id);
  console.log("Project Title:", project.title);
  console.log("Milestone:", milestone.title);
  console.log("Issue Count:", issues.length);
  console.log("\nDetailed Information:");
  console.log(JSON.stringify({ project, milestone, issues }, null, 2));
});
