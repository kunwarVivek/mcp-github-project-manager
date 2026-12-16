import { AIServiceFactory } from "../../../../../services/ai/AIServiceFactory";
import { AI_SPENDING_TOOL_NAMES } from "../../../ai-spending-tools";
import { toOutputJsonSchema } from "../../shared/output-schema";
import {
  type ActionDescription,
  actionsOf,
  describeActions,
  type SpecTool,
  specOf,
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
    "Agent orchestration — task lifecycle, work products, submissions and own state (agent_work), fleet administration, attention, budgets and PM coordination (agent_manage)"
  ),
  system: fromSpecs(
    systemTool,
    "System operations — health check, doctor, setup readiness, audit query and summary, policy"
  ),
  insights: fromSpecs(
    insightsTool,
    "Insights — what needs attention for your role (list), the full feed (list_all), acknowledge (optionally for a set number of hours) or snooze an insight"
  ),
  analytics: fromSpecs(
    analyticsTool,
    "Analytics and role briefs — read-only velocity, burndown, cycle time, throughput, project summary; milestone / sprint health, release readiness, status draft, sprint plan preview; exec summary, standup, capacity, assignment plan, agent scorecards, trends, backlog health, PRD funnel, critical path, bottlenecks, in-flight ETAs, policy against actual"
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

/** Every spec tool that has a catalog entry, to narrow an entry to one tool. */
const SPEC_TOOLS: readonly SpecTool[] = [
  manageProjectTool,
  manageIssuesTool,
  managePrsTool,
  manageMilestonesTool,
  manageSprintsTool,
  manageLabelsTool,
  manageAutomationTool,
  manageEventsTool,
  manageStatusUpdatesTool,
  aiGenerateTool,
  aiAnalyzeTool,
  aiPlanTool,
  agentWorkTool,
  agentManageTool,
  systemTool,
  insightsTool,
  analyticsTool,
  manageBranchesTool,
  manageReleasesTool,
  manageWorkflowsTool,
];

const OVERVIEW_HINT =
  "This is the overview: domain, tool, one-line summary, action names. Call discover_tools again with `domain`, `tool` or `action` for effects, summaries and parameters, or `query` to search. A tool missing from your tool list is outside your role preset: set MCP_TOOL_PRESET, or connect to /mcp?preset=<name> (worker, reviewer, orchestrator, pm, exec, all).";

/** An entry without per-action detail: what the overview shows for a domain. */
const overviewOf = ({ tool, actions, description }: CatalogEntry) => ({
  tool,
  description,
  actions,
});

/**
 * The full JSON Schema of what one action returns on success. Any action may instead answer a
 * refusal: `{ok: false, code, state?, failures?, nextActions}`.
 */
const outputOf = (tool: SpecTool, action: string) => {
  const output = specOf(tool, action)?.output;
  return output ? toOutputJsonSchema(output) : undefined;
};

const withAiStatus = (result: Record<string, unknown>, domains: string[]) =>
  domains.some((d) => d in AI_DOMAINS) ? { ...result, aiStatus: buildAiStatus() } : result;

export async function executeDiscoverTools(args: DiscoverToolsArgs): Promise<unknown> {
  const { domain, tool, action, query } = args;

  let scope: Array<[string, CatalogEntry]> = Object.entries(TOOL_CATALOG);
  if (domain) {
    const entry = TOOL_CATALOG[domain];
    if (!entry) {
      return {
        error: `Unknown domain: ${domain}`,
        available_domains: Object.keys(TOOL_CATALOG),
      };
    }
    scope = [[domain, entry]];
  }

  if (tool) {
    const spec = SPEC_TOOLS.find((t) => t.name === tool);
    const narrowed: Array<[string, CatalogEntry]> = spec
      ? scope
          .filter(([, entry]) => entry.tool.split(" / ").includes(tool))
          .map(([name, entry]) => [
            name,
            {
              ...entry,
              tool: spec.name,
              actions: actionsOf(spec),
              actionDetails: describeActions(spec).map((d) => ({
                ...d,
                output: outputOf(spec, d.action),
              })),
            },
          ])
      : [];
    if (narrowed.length === 0) {
      return {
        error: `Unknown tool: ${tool}`,
        available_tools: SPEC_TOOLS.map((t) => t.name),
      };
    }
    scope = narrowed;
  }

  if (action) {
    const matches = scope.flatMap(([name, entry]) =>
      (entry.actionDetails ?? [])
        .filter((d) => d.action === action)
        .map((detail) => {
          const owner = toolOfAction(entry, tool, action);
          const spec = SPEC_TOOLS.find((t) => t.name === owner);
          return {
            domain: name,
            tool: owner,
            ...detail,
            output: spec ? outputOf(spec, action) : undefined,
          };
        })
    );
    if (matches.length === 0) {
      return {
        error: `Unknown action: ${action}`,
        available_actions: [...new Set(scope.flatMap(([, entry]) => entry.actions))],
      };
    }
    return withAiStatus(
      { matches },
      matches.map((m) => m.domain)
    );
  }

  if (domain || tool) {
    // One entry in full: the shape `domain` has always returned.
    const [[name, entry]] = scope;
    return withAiStatus({ ...entry }, [name]);
  }

  if (query) {
    const q = query.toLowerCase();
    const matches = scope.filter(
      ([, v]) =>
        v.description.toLowerCase().includes(q) ||
        v.actions.some((a) => a.includes(q)) ||
        v.actionDetails?.some((d) => d.summary.toLowerCase().includes(q))
    );
    return withAiStatus(
      Object.fromEntries(matches),
      matches.map(([k]) => k)
    );
  }

  return {
    ...Object.fromEntries(Object.entries(TOOL_CATALOG).map(([k, v]) => [k, overviewOf(v)])),
    aiStatus: buildAiStatus(),
    hint: OVERVIEW_HINT,
  };
}

/** The tool an action belongs to: the requested one, else the one of the entry that declares it. */
function toolOfAction(entry: CatalogEntry, requested: string | undefined, action: string): string {
  if (requested) return requested;
  const names = entry.tool.split(" / ");
  return (
    names.find((n) => SPEC_TOOLS.some((t) => t.name === n && actionsOf(t).includes(action))) ??
    entry.tool
  );
}
