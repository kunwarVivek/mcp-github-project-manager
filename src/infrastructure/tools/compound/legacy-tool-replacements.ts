/**
 * Where each retired granular tool name went.
 *
 * The granular tool layer no longer exists: MCP clients can only call the
 * compound tools. A client (or an agent trained on an older release) that still
 * calls `list_projects` must be told to call `manage_project` with
 * `{"action": "list"}` instead of getting a bare "not found". There are no
 * aliases: the legacy name never executes.
 *
 * This is a static table of retired names. `unknown-tool.test.ts` pins that
 * every entry points at a compound tool and action that really exist, so a
 * renamed action cannot leave it stale.
 */

export interface ToolReplacement {
  tool: string;
  action: string;
  /** Extra guidance when the replacement does not do what the retired tool did. */
  note?: string;
}

/** Retired granular tool name -> the compound tool and action that replaces it. */
const REPLACEMENTS: Readonly<Record<string, ToolReplacement>> = {
  create_project: { tool: "manage_project", action: "create" },
  list_projects: { tool: "manage_project", action: "list" },
  get_project: { tool: "manage_project", action: "get" },
  update_project: { tool: "manage_project", action: "update" },
  delete_project: { tool: "manage_project", action: "delete" },
  get_project_readme: { tool: "manage_project", action: "get_readme" },
  update_project_readme: { tool: "manage_project", action: "update_readme" },
  create_project_field: { tool: "manage_project", action: "create_field" },
  list_project_fields: { tool: "manage_project", action: "list_fields" },
  update_project_field: { tool: "manage_project", action: "update_field" },
  create_project_view: { tool: "manage_project", action: "create_view" },
  list_project_views: { tool: "manage_project", action: "list_views" },
  update_project_view: { tool: "manage_project", action: "update_view" },
  delete_project_view: { tool: "manage_project", action: "delete_view" },
  add_project_item: { tool: "manage_project", action: "add_item" },
  remove_project_item: { tool: "manage_project", action: "remove_item" },
  list_project_items: { tool: "manage_project", action: "list_items" },
  archive_project_item: { tool: "manage_project", action: "archive_item" },
  unarchive_project_item: { tool: "manage_project", action: "unarchive_item" },
  set_field_value: { tool: "manage_project", action: "set_field_value" },
  get_field_value: { tool: "manage_project", action: "get_field_value" },
  clear_field_value: { tool: "manage_project", action: "clear_field_value" },
  close_project: { tool: "manage_project", action: "close" },
  reopen_project: { tool: "manage_project", action: "reopen" },
  mark_project_as_template: { tool: "manage_project", action: "mark_as_template" },
  unmark_project_as_template: { tool: "manage_project", action: "unmark_as_template" },
  copy_project_from_template: { tool: "manage_project", action: "copy_from_template" },
  list_organization_templates: { tool: "manage_project", action: "list_templates" },
  link_project_to_repository: { tool: "manage_project", action: "link_to_repo" },
  unlink_project_from_repository: { tool: "manage_project", action: "unlink_from_repo" },
  link_project_to_team: { tool: "manage_project", action: "link_to_team" },
  unlink_project_from_team: { tool: "manage_project", action: "unlink_from_team" },
  list_linked_repositories: { tool: "manage_project", action: "list_linked_repos" },
  list_linked_teams: { tool: "manage_project", action: "list_linked_teams" },
  update_item_position: { tool: "manage_project", action: "update_item_position" },
  filter_project_items: { tool: "manage_project", action: "filter_items" },
  create_issue: { tool: "manage_issues", action: "create" },
  list_issues: { tool: "manage_issues", action: "list" },
  get_issue: { tool: "manage_issues", action: "get" },
  update_issue: { tool: "manage_issues", action: "update" },
  create_issue_comment: { tool: "manage_issues", action: "create_comment" },
  update_issue_comment: { tool: "manage_issues", action: "update_comment" },
  delete_issue_comment: { tool: "manage_issues", action: "delete_comment" },
  list_issue_comments: { tool: "manage_issues", action: "list_comments" },
  create_draft_issue: { tool: "manage_issues", action: "create_draft" },
  update_draft_issue: { tool: "manage_issues", action: "update_draft" },
  delete_draft_issue: { tool: "manage_issues", action: "delete_draft" },
  convert_draft_issue: { tool: "manage_issues", action: "convert_draft" },
  search_issues_advanced: { tool: "manage_issues", action: "search_advanced" },
  add_sub_issue: { tool: "manage_issues", action: "add_sub_issue" },
  list_sub_issues: { tool: "manage_issues", action: "list_sub_issues" },
  get_parent_issue: { tool: "manage_issues", action: "get_parent_issue" },
  reprioritize_sub_issue: { tool: "manage_issues", action: "reprioritize_sub_issue" },
  remove_sub_issue: { tool: "manage_issues", action: "remove_sub_issue" },
  create_pull_request: { tool: "manage_prs", action: "create" },
  get_pull_request: { tool: "manage_prs", action: "get" },
  list_pull_requests: { tool: "manage_prs", action: "list" },
  update_pull_request: { tool: "manage_prs", action: "update" },
  merge_pull_request: { tool: "manage_prs", action: "merge" },
  list_pull_request_reviews: { tool: "manage_prs", action: "list_reviews" },
  create_pull_request_review: { tool: "manage_prs", action: "create_review" },
  create_milestone: { tool: "manage_milestones", action: "create" },
  list_milestones: { tool: "manage_milestones", action: "list" },
  update_milestone: { tool: "manage_milestones", action: "update" },
  delete_milestone: { tool: "manage_milestones", action: "delete" },
  get_milestone_metrics: { tool: "manage_milestones", action: "get_metrics" },
  get_overdue_milestones: { tool: "manage_milestones", action: "get_overdue" },
  get_upcoming_milestones: { tool: "manage_milestones", action: "get_upcoming" },
  create_sprint: { tool: "manage_sprints", action: "create" },
  list_sprints: { tool: "manage_sprints", action: "list" },
  get_current_sprint: { tool: "manage_sprints", action: "get_current" },
  update_sprint: { tool: "manage_sprints", action: "update" },
  add_issues_to_sprint: { tool: "manage_sprints", action: "add_issues" },
  remove_issues_from_sprint: { tool: "manage_sprints", action: "remove_issues" },
  get_sprint_metrics: { tool: "manage_sprints", action: "get_metrics" },
  plan_sprint: { tool: "manage_sprints", action: "plan" },
  get_iteration_configuration: { tool: "manage_sprints", action: "get_config" },
  get_current_iteration: { tool: "manage_sprints", action: "get_current" },
  get_iteration_items: { tool: "manage_sprints", action: "list_items" },
  get_iteration_by_date: { tool: "manage_sprints", action: "find_by_date" },
  assign_items_to_iteration: { tool: "manage_sprints", action: "assign_items" },
  create_label: { tool: "manage_labels", action: "create" },
  list_labels: { tool: "manage_labels", action: "list" },
  list_project_workflows: { tool: "manage_automation", action: "list_workflows" },
  get_project_workflow: { tool: "manage_automation", action: "get_workflow" },
  delete_project_workflow: { tool: "manage_automation", action: "delete_workflow" },
  create_status_update: { tool: "manage_status_updates", action: "create" },
  list_status_updates: { tool: "manage_status_updates", action: "list" },
  get_status_update: { tool: "manage_status_updates", action: "get" },
  generate_prd: { tool: "ai_generate", action: "draft_prd" },
  enhance_prd: { tool: "ai_generate", action: "revise_prd" },
  parse_prd: { tool: "ai_generate", action: "generate_tasks" },
  add_feature: { tool: "ai_generate", action: "add_feature" },
  get_next_task: { tool: "ai_generate", action: "get_next_task" },
  analyze_task_complexity: { tool: "ai_generate", action: "analyze_complexity" },
  expand_task: { tool: "ai_generate", action: "expand_task" },
  create_traceability_matrix: { tool: "ai_generate", action: "create_traceability_matrix" },
  enrich_issue: { tool: "ai_analyze", action: "enrich_issue" },
  enrich_issue_sections: { tool: "ai_analyze", action: "enrich_issue_sections" },
  enrich_issues_bulk: { tool: "ai_analyze", action: "enrich_bulk" },
  triage_issue: { tool: "ai_analyze", action: "triage_issue" },
  triage_all_issues: { tool: "ai_analyze", action: "triage_all" },
  suggest_labels: { tool: "ai_analyze", action: "suggest_labels" },
  detect_duplicates: { tool: "ai_analyze", action: "detect_duplicates" },
  find_related_issues: { tool: "ai_analyze", action: "find_related" },
  generate_roadmap: { tool: "ai_plan", action: "plan_project_roadmap" },
  generate_roadmap_requirements: { tool: "ai_plan", action: "generate_roadmap" },
  generate_roadmap_visualization: { tool: "ai_plan", action: "generate_visualization" },
  calculate_sprint_capacity: { tool: "ai_plan", action: "calculate_capacity" },
  prioritize_backlog: { tool: "ai_plan", action: "prioritize_backlog" },
  assess_sprint_risk: { tool: "ai_plan", action: "assess_risk" },
  suggest_sprint_composition: { tool: "ai_plan", action: "suggest_composition" },
  register_agent: { tool: "agent_work", action: "register" },
  checkout_task: { tool: "agent_work", action: "checkout_task" },
  release_task: { tool: "agent_work", action: "release_task" },
  complete_task: { tool: "agent_work", action: "complete_task" },
  agent_heartbeat: { tool: "agent_work", action: "heartbeat" },
  check_work_status: { tool: "agent_work", action: "check_work_status" },
  get_task_context: { tool: "agent_work", action: "get_task_context" },
  submit_work_product: { tool: "agent_work", action: "submit_work_product" },
  submit_for_review: { tool: "agent_work", action: "submit_for_review" },
  approve_task: { tool: "agent_work", action: "approve_task" },
  reject_task: { tool: "agent_work", action: "reject_task" },
  list_agents: { tool: "agent_manage", action: "list" },
  deregister_agent: { tool: "agent_manage", action: "deregister" },
  get_agent_activity: { tool: "agent_manage", action: "get_activity" },
  get_budget_status: { tool: "agent_manage", action: "get_budget" },
  set_agent_budget: { tool: "agent_manage", action: "set_budget" },
  reclaim_stale_tasks: { tool: "agent_manage", action: "reclaim_stale" },
  record_usage: { tool: "agent_manage", action: "record_usage" },
  get_agent_metrics: { tool: "agent_manage", action: "get_metrics" },
  setup_agent_fields: { tool: "agent_manage", action: "setup_fields" },
  health_check: { tool: "system", action: "health_check" },
};

/** The compound tool + action that replaces a retired granular tool name, if any. */
export function findToolReplacement(legacyName: string): ToolReplacement | undefined {
  return Object.hasOwn(REPLACEMENTS, legacyName) ? REPLACEMENTS[legacyName] : undefined;
}

/** Every legacy name with a replacement (for the table-completeness test). */
export function listLegacyToolNames(): string[] {
  return Object.keys(REPLACEMENTS);
}
