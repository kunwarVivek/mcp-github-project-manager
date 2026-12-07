/**
 * Where each retired granular tool name went.
 *
 * The granular tools stay registered as internal implementation contracts but
 * MCP clients can only call the compound tools. A client (or an agent trained
 * on an older release) that still calls `list_projects` must be told to call
 * `manage_project` with `{"action": "list"}` instead of getting a bare
 * "not found". There are no aliases: the legacy name never executes.
 *
 * `legacy-tool-replacements.test.ts` pins that every granular tool registered
 * in `ToolRegistry` has an entry here and that every entry points at an action
 * the compound tool really declares, so a new granular tool or a renamed
 * action cannot leave this table stale.
 */

export interface ToolReplacement {
  replacementTool: string;
  replacementAction: string;
}

/** compound tool -> { legacy granular name -> compound action } */
const REPLACEMENTS_BY_COMPOUND: Record<string, Record<string, string>> = {
  manage_project: {
    create_project: "create",
    list_projects: "list",
    get_project: "get",
    update_project: "update",
    delete_project: "delete",
    get_project_readme: "get_readme",
    update_project_readme: "update_readme",
    create_project_field: "create_field",
    list_project_fields: "list_fields",
    update_project_field: "update_field",
    create_project_view: "create_view",
    list_project_views: "list_views",
    update_project_view: "update_view",
    delete_project_view: "delete_view",
    add_project_item: "add_item",
    remove_project_item: "remove_item",
    list_project_items: "list_items",
    archive_project_item: "archive_item",
    unarchive_project_item: "unarchive_item",
    set_field_value: "set_field_value",
    get_field_value: "get_field_value",
    clear_field_value: "clear_field_value",
    close_project: "close",
    reopen_project: "reopen",
    mark_project_as_template: "mark_as_template",
    unmark_project_as_template: "unmark_as_template",
    copy_project_from_template: "copy_from_template",
    list_organization_templates: "list_templates",
    link_project_to_repository: "link_to_repo",
    unlink_project_from_repository: "unlink_from_repo",
    link_project_to_team: "link_to_team",
    unlink_project_from_team: "unlink_from_team",
    list_linked_repositories: "list_linked_repos",
    list_linked_teams: "list_linked_teams",
    update_item_position: "update_item_position",
    filter_project_items: "filter_items",
  },
  manage_issues: {
    create_issue: "create",
    list_issues: "list",
    get_issue: "get",
    update_issue: "update",
    create_issue_comment: "create_comment",
    update_issue_comment: "update_comment",
    delete_issue_comment: "delete_comment",
    list_issue_comments: "list_comments",
    create_draft_issue: "create_draft",
    update_draft_issue: "update_draft",
    delete_draft_issue: "delete_draft",
    convert_draft_issue: "convert_draft",
    search_issues_advanced: "search_advanced",
    add_sub_issue: "add_sub_issue",
    list_sub_issues: "list_sub_issues",
    get_parent_issue: "get_parent_issue",
    reprioritize_sub_issue: "reprioritize_sub_issue",
    remove_sub_issue: "remove_sub_issue",
  },
  manage_prs: {
    create_pull_request: "create",
    get_pull_request: "get",
    list_pull_requests: "list",
    update_pull_request: "update",
    merge_pull_request: "merge",
    list_pull_request_reviews: "list_reviews",
    create_pull_request_review: "create_review",
  },
  manage_milestones: {
    create_milestone: "create",
    list_milestones: "list",
    update_milestone: "update",
    delete_milestone: "delete",
    get_milestone_metrics: "get_metrics",
    get_overdue_milestones: "get_overdue",
    get_upcoming_milestones: "get_upcoming",
  },
  manage_sprints: {
    create_sprint: "create",
    list_sprints: "list",
    get_current_sprint: "get_current",
    update_sprint: "update",
    add_issues_to_sprint: "add_issues",
    remove_issues_from_sprint: "remove_issues",
    get_sprint_metrics: "get_metrics",
    plan_sprint: "plan",
  },
  manage_labels: {
    create_label: "create",
    list_labels: "list",
  },
  manage_automation: {
    list_project_workflows: "list_workflows",
    get_project_workflow: "get_workflow",
    delete_project_workflow: "delete_workflow",
  },
  manage_iterations: {
    get_iteration_configuration: "get_config",
    get_current_iteration: "get_current",
    get_iteration_items: "get_items",
    get_iteration_by_date: "get_by_date",
    assign_items_to_iteration: "assign_items",
  },
  manage_status_updates: {
    create_status_update: "create",
    list_status_updates: "list",
    get_status_update: "get",
  },
  ai_generate: {
    generate_prd: "generate_prd",
    enhance_prd: "enhance_prd",
    parse_prd: "parse_prd",
    add_feature: "add_feature",
    get_next_task: "get_next_task",
    analyze_task_complexity: "analyze_complexity",
    expand_task: "expand_task",
    create_traceability_matrix: "create_traceability_matrix",
  },
  ai_analyze: {
    enrich_issue: "enrich_issue",
    enrich_issue_sections: "enrich_issue_sections",
    enrich_issues_bulk: "enrich_bulk",
    triage_issue: "triage_issue",
    triage_all_issues: "triage_all",
    suggest_labels: "suggest_labels",
    detect_duplicates: "detect_duplicates",
    find_related_issues: "find_related",
  },
  ai_plan: {
    create_roadmap: "generate_roadmap",
    generate_roadmap: "generate_roadmap",
    generate_roadmap_requirements: "generate_roadmap",
    generate_roadmap_visualization: "generate_visualization",
    calculate_sprint_capacity: "calculate_capacity",
    prioritize_backlog: "prioritize_backlog",
    assess_sprint_risk: "assess_risk",
    suggest_sprint_composition: "suggest_composition",
  },
  agent_work: {
    register_agent: "register",
    checkout_task: "checkout_task",
    release_task: "release_task",
    complete_task: "complete_task",
    agent_heartbeat: "heartbeat",
    check_work_status: "check_work_status",
    get_task_context: "get_task_context",
    submit_for_review: "submit_for_review",
    approve_task: "approve_task",
    reject_task: "reject_task",
  },
  agent_manage: {
    list_agents: "list",
    deregister_agent: "deregister",
    get_agent_activity: "get_activity",
    submit_work_product: "submit_work_product",
    get_budget_status: "get_budget",
    set_agent_budget: "set_budget",
    reclaim_stale_tasks: "reclaim_stale",
    record_usage: "record_usage",
    get_agent_metrics: "get_metrics",
    setup_agent_fields: "setup_fields",
  },
  system: {
    health_check: "health_check",
  },
};

const REPLACEMENTS = new Map<string, ToolReplacement>(
  Object.entries(REPLACEMENTS_BY_COMPOUND).flatMap(([replacementTool, actions]) =>
    Object.entries(actions).map(([legacyName, replacementAction]): [string, ToolReplacement] => [
      legacyName,
      { replacementTool, replacementAction },
    ])
  )
);

/** The compound tool + action that replaces a retired granular tool name, if any. */
export function findToolReplacement(legacyName: string): ToolReplacement | undefined {
  return REPLACEMENTS.get(legacyName);
}

/** Every legacy name with a replacement (for the table-completeness test). */
export function listLegacyToolNames(): string[] {
  return [...REPLACEMENTS.keys()];
}
