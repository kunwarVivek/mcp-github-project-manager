/**
 * Public surface of the compound tool layer: one module per tool under
 * `tools/<tool_name>/` (`schema.ts` = zod input schema, `executor.ts` = action
 * dispatch), helpers shared by several tools under `../shared/`.
 */

import type { SpecTool } from "../shared/spec";
import { agentManageSchema, agentManageTool } from "./agent_manage/schema";
import { agentWorkSchema, agentWorkTool } from "./agent_work/schema";
import { aiAnalyzeSchema, aiAnalyzeTool } from "./ai_analyze/schema";
import { aiGenerateSchema, aiGenerateTool } from "./ai_generate/schema";
import { aiPlanSchema, aiPlanTool } from "./ai_plan/schema";
import { analyticsSchema, analyticsTool } from "./analytics/schema";
import { discoverToolsSchema } from "./discover_tools/schema";
import { insightsSchema, insightsTool } from "./insights/schema";
import { manageAutomationSchema, manageAutomationTool } from "./manage_automation/schema";
import { manageBranchesSchema, manageBranchesTool } from "./manage_branches/schema";
import { manageEventsSchema, manageEventsTool } from "./manage_events/schema";
import { manageIssuesSchema, manageIssuesTool } from "./manage_issues/schema";
import { manageLabelsSchema, manageLabelsTool } from "./manage_labels/schema";
import { manageMilestonesSchema, manageMilestonesTool } from "./manage_milestones/schema";
import { manageProjectSchema, manageProjectTool } from "./manage_project/schema";
import { managePrsSchema, managePrsTool } from "./manage_prs/schema";
import { manageReleasesSchema, manageReleasesTool } from "./manage_releases/schema";
import { manageSprintsSchema, manageSprintsTool } from "./manage_sprints/schema";
import { manageStatusUpdatesSchema, manageStatusUpdatesTool } from "./manage_status_updates/schema";
import { manageWorkflowsSchema, manageWorkflowsTool } from "./manage_workflows/schema";
import { systemSchema, systemTool } from "./system/schema";

export const compoundSchemas = {
  manage_project: manageProjectSchema,
  manage_issues: manageIssuesSchema,
  manage_prs: managePrsSchema,
  manage_milestones: manageMilestonesSchema,
  manage_sprints: manageSprintsSchema,
  manage_labels: manageLabelsSchema,
  manage_automation: manageAutomationSchema,
  manage_branches: manageBranchesSchema,
  manage_releases: manageReleasesSchema,
  manage_workflows: manageWorkflowsSchema,
  manage_events: manageEventsSchema,
  manage_status_updates: manageStatusUpdatesSchema,
  ai_generate: aiGenerateSchema,
  ai_analyze: aiAnalyzeSchema,
  ai_plan: aiPlanSchema,
  agent_work: agentWorkSchema,
  agent_manage: agentManageSchema,
  system: systemSchema,
  discover_tools: discoverToolsSchema,
  analytics: analyticsSchema,
  insights: insightsSchema,
} as const;

/**
 * Tools defined from per-action specs (ADR-015). The guard validates their calls
 * with the zod schema and `discover_tools` derives their catalog entry from the specs.
 * Add a tool here when it is converted.
 */
export const specTools: readonly SpecTool[] = [
  manageLabelsTool,
  manageProjectTool,
  manageIssuesTool,
  manageMilestonesTool,
  insightsTool,
  systemTool,
  manageEventsTool,
  manageSprintsTool,
  manageStatusUpdatesTool,
  analyticsTool,
  managePrsTool,
  manageReleasesTool,
  manageWorkflowsTool,
  manageBranchesTool,
  manageAutomationTool,
  aiAnalyzeTool,
  aiGenerateTool,
  aiPlanTool,
  agentWorkTool,
  agentManageTool,
];

export type CompoundToolName = keyof typeof compoundSchemas;

export * from "./agent_manage/executor";
export * from "./agent_manage/schema";
export * from "./agent_work/executor";
export * from "./agent_work/schema";
export * from "./ai_analyze/executor";
export * from "./ai_analyze/schema";
export * from "./ai_generate/executor";
export * from "./ai_generate/schema";
export * from "./ai_plan/executor";
export * from "./ai_plan/schema";
export * from "./analytics/executor";
export * from "./analytics/schema";
export * from "./discover_tools/executor";
export * from "./discover_tools/schema";
export * from "./insights/executor";
export * from "./insights/schema";
export * from "./manage_automation/executor";
export * from "./manage_automation/schema";
export * from "./manage_branches/executor";
export * from "./manage_branches/schema";
export * from "./manage_events/executor";
export * from "./manage_events/schema";
export * from "./manage_issues/executor";
export * from "./manage_issues/schema";
export * from "./manage_labels/executor";
export * from "./manage_labels/schema";
export * from "./manage_milestones/executor";
export * from "./manage_milestones/schema";
export * from "./manage_project/executor";
export * from "./manage_project/schema";
export * from "./manage_prs/executor";
export * from "./manage_prs/schema";
export * from "./manage_releases/executor";
export * from "./manage_releases/schema";
export * from "./manage_sprints/executor";
export * from "./manage_sprints/schema";
export * from "./manage_status_updates/executor";
export * from "./manage_status_updates/schema";
export * from "./manage_workflows/executor";
export * from "./manage_workflows/schema";
export * from "./system/executor";
export * from "./system/schema";
