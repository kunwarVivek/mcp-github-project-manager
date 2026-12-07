import { AIServiceFactory } from "../../../../../services/ai/AIServiceFactory";
import { AI_SPENDING_TOOL_NAMES } from "../../../ai-spending-tools";
import {
  type ActionDescription,
  actionsOf,
  describeActions,
  type SpecTool,
} from "../../shared/spec";
import { agentManageTool } from "../agent_manage/schema";
import { agentWorkTool } from "../agent_work/schema";
import { aiAnalyzeTool } from "../ai_analyze/schema";
import { aiGenerateTool } from "../ai_generate/schema";
import { aiPlanTool } from "../ai_plan/schema";
import { analyticsTool } from "../analytics/schema";
import { insightsTool } from "../insights/schema";
import { manageAutomationTool } from "../manage_automation/schema";
import { manageBranchesTool } from "../manage_branches/schema";
import { manageEventsTool } from "../manage_events/schema";
import { manageIssuesTool } from "../manage_issues/schema";
import { manageLabelsTool } from "../manage_labels/schema";
import { manageMilestonesTool } from "../manage_milestones/schema";
import { manageProjectTool } from "../manage_project/schema";
import { managePrsTool } from "../manage_prs/schema";
import { manageReleasesTool } from "../manage_releases/schema";
import { manageSprintsTool } from "../manage_sprints/schema";
import { manageStatusUpdatesTool } from "../manage_status_updates/schema";
import { manageWorkflowsTool } from "../manage_workflows/schema";
import { systemTool } from "../system/schema";
import type { DiscoverToolsArgs } from "./schema";

interface CatalogEntry {
  tool: string;
  actions: string[];
  description: string;
  /** Per-action effect, summary and parameters; present for tools built from action specs. */
  actionDetails?: ActionDescription[];
}

/** The catalog entry of a spec tool, derived from its specs so it cannot drift from the schema. */
const fromSpecs = (tool: SpecTool, description: string): CatalogEntry => ({
  tool: tool.name,
  actions: actionsOf(tool),
  description,
  actionDetails: describeActions(tool),
});

/**
 * One catalog domain served by several spec tools (agents: agent_work + agent_manage).
 * Action names are unique across the tools, so `actionDetails` stays unambiguous.
 */
const fromSpecsOf = (tools: readonly SpecTool[], description: string): CatalogEntry => ({
  tool: tools.map((t) => t.name).join(" / "),
  actions: tools.flatMap(actionsOf),
  description,
  actionDetails: tools.flatMap(describeActions),
});

/** Tool catalog keyed by domain. */
const TOOL_CATALOG: Record<string, CatalogEntry> = {
  projects: fromSpecs(
    manageProjectTool,
    "GitHub Projects v2 — projects (delete previews with dryRun), readme, fields, views, items, field values, templates, repo/team links, collaborator roles; lists are paged"
  ),
  issues: fromSpecs(
    manageIssuesTool,
    "Issues — create, list (paged), update, search, comments, drafts, sub-issues, blocking dependencies, issue types"
  ),
  pull_requests: fromSpecs(
    managePrsTool,
    "Pull requests — create, list (paged), review, merge (dryRun previews)"
  ),
  milestones: fromSpecs(
    manageMilestonesTool,
    "Milestones — create, list (paged), update, delete (dryRun previews), progress metrics, overdue/upcoming tracking"
  ),
  sprints: fromSpecs(
    manageSprintsTool,
    "Sprints — project iterations: CRUD, planning, issue and item assignment, metrics, configuration, date lookup (delete previews with dryRun, else needs confirm: true)"
  ),
  labels: fromSpecs(manageLabelsTool, "Labels — create and list repository labels"),
  automation: fromSpecs(
    manageAutomationTool,
    "Project automations — list (paged), read and delete (dryRun previews) project workflows"
  ),
  events: fromSpecs(
    manageEventsTool,
    "Event system — subscribe to webhooks, query recent events, replay history"
  ),
  status_updates: fromSpecs(
    manageStatusUpdatesTool,
    "Project status updates — create, list (paged), retrieve status reports"
  ),
  ai_generation: fromSpecs(
    aiGenerateTool,
    "AI-powered generation — PRDs as issues (draft/get/revise), task plans, features, traceability, next-task ranking, task materialization to GitHub issues"
  ),
  ai_analysis: fromSpecs(
    aiAnalyzeTool,
    "AI-powered analysis — issue enrichment and triage (preview unless apply: true), labels, duplicates, relationships"
  ),
  ai_planning: fromSpecs(
    aiPlanTool,
    "AI-powered planning — capacity, backlog prioritization, risk, sprint composition, roadmaps"
  ),
  agents: fromSpecsOf(
    [agentWorkTool, agentManageTool],
    "Agent orchestration — task lifecycle and own state (agent_work), fleet administration, attention, budgets and PM coordination (agent_manage)"
  ),
  system: fromSpecs(
    systemTool,
    "System operations — health check, doctor, audit query, policy, project field setup"
  ),
  insights: fromSpecs(
    insightsTool,
    "Insights — what needs attention for your role (list), the full feed (list_all), acknowledge or snooze an insight"
  ),
  analytics: fromSpecs(
    analyticsTool,
    "Analytics and role briefs — read-only velocity, burndown, cycle time, throughput, project summary; milestone / sprint health, release readiness, status draft, sprint plan preview"
  ),
  branches: fromSpecs(
    manageBranchesTool,
    "GitHub branch protection — inspect, update (merged onto current rules, dryRun previews), remove (dryRun previews) protection rules; list branches"
  ),
  releases: fromSpecs(
    manageReleasesTool,
    "GitHub Releases — create, list (paged), read, update, delete (dryRun previews) releases; fetch the latest one"
  ),
  workflows: fromSpecs(
    manageWorkflowsTool,
    "GitHub Actions — list workflows, trigger a dispatch, inspect runs (paged) and logs, cancel a run (dryRun previews)"
  ),
};

/** Domains whose tools are AI-powered. */
const AI_DOMAINS: Record<string, true> = {
  ai_generation: true,
  ai_analysis: true,
  ai_planning: true,
};

function buildAiStatus(): {
  available: boolean;
  providers: Array<{ name: string; configured: boolean; healthy: boolean }>;
  degradedTools: string[];
} {
  const factory = AIServiceFactory.getInstance();
  const status = factory.getAvailabilityStatus();
  return {
    ...status,
    degradedTools: status.available ? [] : [...AI_SPENDING_TOOL_NAMES],
  };
}

export async function executeDiscoverTools(args: DiscoverToolsArgs): Promise<unknown> {
  const { domain, query } = args;

  if (domain) {
    const entry = TOOL_CATALOG[domain];
    if (!entry) {
      return {
        error: `Unknown domain: ${domain}`,
        available_domains: Object.keys(TOOL_CATALOG),
      };
    }
    // Include aiStatus when querying an AI domain
    if (domain in AI_DOMAINS) {
      return { ...entry, aiStatus: buildAiStatus() };
    }
    return entry;
  }

  if (query) {
    const q = query.toLowerCase();
    const matches = Object.entries(TOOL_CATALOG).filter(
      ([, v]) =>
        v.description.toLowerCase().includes(q) ||
        v.actions.some((a) => a.includes(q)) ||
        v.actionDetails?.some((d) => d.summary.toLowerCase().includes(q))
    );
    const result = Object.fromEntries(matches);
    // Include aiStatus when any AI domain matched
    const hasAiDomain = matches.some(([k]) => k in AI_DOMAINS);
    if (hasAiDomain) {
      return { ...result, aiStatus: buildAiStatus() };
    }
    return result;
  }

  return { ...TOOL_CATALOG, aiStatus: buildAiStatus() };
}
