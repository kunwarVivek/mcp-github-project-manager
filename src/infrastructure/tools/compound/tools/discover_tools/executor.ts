import { AIServiceFactory } from "../../../../../services/ai/AIServiceFactory";
import { AI_SPENDING_TOOL_NAMES } from "../../../ai-spending-tools";
import {
  type ActionDescription,
  actionsOf,
  describeActions,
  type SpecTool,
} from "../../shared/spec";
import { manageLabelsTool } from "../manage_labels/schema";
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

/** Tool catalog keyed by domain. */
const TOOL_CATALOG: Record<string, CatalogEntry> = {
  projects: {
    tool: "manage_project",
    actions: [
      "create",
      "list",
      "get",
      "update",
      "delete",
      "get_readme",
      "update_readme",
      "create_field",
      "list_fields",
      "update_field",
      "create_view",
      "list_views",
      "update_view",
      "delete_view",
      "add_item",
      "remove_item",
      "list_items",
      "archive_item",
      "unarchive_item",
      "set_field_value",
      "get_field_value",
      "clear_field_value",
      "close",
      "reopen",
      "mark_as_template",
      "unmark_as_template",
      "copy_from_template",
      "list_templates",
      "link_to_repo",
      "unlink_from_repo",
      "link_to_team",
      "unlink_from_team",
      "list_linked_repos",
      "list_linked_teams",
      "update_item_position",
      "filter_items",
      "setup_agent_fields",
      "set_collaborators",
    ],
    description: "GitHub Projects v2 management — CRUD, fields, views, items, templates, linking",
  },
  issues: {
    tool: "manage_issues",
    actions: [
      "create",
      "list",
      "get",
      "update",
      "create_comment",
      "update_comment",
      "delete_comment",
      "list_comments",
      "create_draft",
      "update_draft",
      "delete_draft",
      "convert_draft",
      "search_advanced",
      "add_sub_issue",
      "list_sub_issues",
      "get_parent_issue",
      "reprioritize_sub_issue",
      "remove_sub_issue",
      "list_dependencies",
      "add_blocker",
      "remove_blocker",
      "list_issue_types",
    ],
    description:
      "GitHub Issues — CRUD, comments, drafts, sub-issues, advanced search, native blockers and issue types",
  },
  pull_requests: {
    tool: "manage_prs",
    actions: ["create", "get", "list", "update", "merge", "list_reviews", "create_review"],
    description: "Pull requests — create, review, merge",
  },
  milestones: {
    tool: "manage_milestones",
    actions: ["create", "list", "update", "delete", "get_metrics", "get_overdue", "get_upcoming"],
    description: "Milestones — CRUD, metrics, overdue/upcoming tracking",
  },
  sprints: {
    tool: "manage_sprints",
    actions: [
      "create",
      "list",
      "get_current",
      "update",
      "add_issues",
      "remove_issues",
      "get_metrics",
      "plan",
      "delete",
    ],
    description:
      "Sprints — CRUD (delete needs confirm: true), issue assignment, metrics, AI-powered planning",
  },
  labels: fromSpecs(manageLabelsTool, "Labels — create and list repository labels"),
  automation: {
    tool: "manage_automation",
    actions: ["list_workflows", "get_workflow", "delete_workflow"],
    description: "Project automations — list, read and delete project workflows",
  },
  iterations: {
    tool: "manage_iterations",
    actions: ["get_config", "get_current", "get_items", "get_by_date", "assign_items"],
    description: "Iterations — configuration, current iteration, item assignment",
  },
  events: {
    tool: "manage_events",
    actions: ["subscribe", "get_recent", "replay"],
    description: "Event system — subscribe to webhooks, query recent events, replay history",
  },
  status_updates: {
    tool: "manage_status_updates",
    actions: ["create", "list", "get"],
    description: "Project status updates — create, list, retrieve status reports",
  },
  ai_generation: {
    tool: "ai_generate",
    actions: [
      "generate_prd",
      "enhance_prd",
      "parse_prd",
      "add_feature",
      "get_next_task",
      "analyze_complexity",
      "expand_task",
      "create_traceability_matrix",
      "materialize_tasks",
    ],
    description:
      "AI-powered generation — PRDs, tasks, features, traceability, task materialization to GitHub issues",
  },
  ai_analysis: {
    tool: "ai_analyze",
    actions: [
      "enrich_issue",
      "enrich_issue_sections",
      "enrich_bulk",
      "triage_issue",
      "triage_all",
      "suggest_labels",
      "detect_duplicates",
      "find_related",
    ],
    description:
      "AI-powered analysis — issue enrichment, triaging, labels, duplicates, relationships",
  },
  ai_planning: {
    tool: "ai_plan",
    actions: [
      "calculate_capacity",
      "prioritize_backlog",
      "assess_risk",
      "suggest_composition",
      "generate_roadmap",
      "generate_visualization",
    ],
    description: "AI-powered planning — capacity, backlog prioritization, risk, roadmaps",
  },
  agents: {
    tool: "agent_work / agent_manage",
    actions: [
      "register",
      "checkout_task",
      "release_task",
      "complete_task",
      "heartbeat",
      "check_work_status",
      "get_task_context",
      "submit_for_review",
      "approve_task",
      "reject_task",
      "validate_work_product",
      "get_handoff_context",
      "list",
      "deregister",
      "get_activity",
      "submit_work_product",
      "get_budget",
      "set_budget",
      "reclaim_stale",
      "record_usage",
      "get_metrics",
      "setup_fields",
      "assign_task",
      "get_swarm_status",
      "rebalance_workload",
      "decompose_task",
      "smart_assign",
      "converge_project",
      "converge_until_done",
      "cleanup_registry",
    ],
    description:
      "Agent orchestration — task lifecycle (agent_work), administration (agent_manage), PM coordination (assign_task, get_swarm_status, rebalance_workload with stale reclaim plus smart assignment)",
  },
  system: {
    tool: "system",
    actions: ["health_check", "setup_project_fields"],
    description: "System operations — health check, project field setup",
  },
  analytics: {
    tool: "analytics",
    actions: ["sprint_velocity", "sprint_burndown", "cycle_time", "throughput", "project_summary"],
    description:
      "Analytics — read-only sprint velocity and burndown, cycle time, throughput, project summary",
  },
  branches: {
    tool: "manage_branches",
    actions: ["get_protection", "update_protection", "delete_protection", "list_branches"],
    description:
      "GitHub branch protection — inspect, update, or remove protection rules; list branches",
  },
  releases: {
    tool: "manage_releases",
    actions: ["create", "list", "get", "update", "delete", "get_latest"],
    description:
      "GitHub Releases — create, list, read, update, delete releases; fetch the latest one",
  },
  workflows: {
    tool: "manage_workflows",
    actions: [
      "list_workflows",
      "trigger_dispatch",
      "get_run",
      "list_runs",
      "get_run_logs",
      "cancel_run",
    ],
    description:
      "GitHub Actions — list workflows, trigger a dispatch, inspect runs and logs, cancel a run",
  },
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
