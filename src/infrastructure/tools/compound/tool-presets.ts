/**
 * Role presets (ADR-022): which compound tools a connection lists in `tools/list`.
 *
 * A model pays for every listed tool in context, whatever it calls, so a worker
 * that needs three tools should not be handed twenty-one. A preset is the set of
 * tools one role works with; `all` (the default) lists everything. A preset
 * combines with `MCP_TOOL_GROUPS` by intersection, and `discover_tools` is in
 * every preset so an agent can still learn what exists outside its own.
 *
 * Kept free of runtime imports so the HTTP route can validate a `?preset=` value
 * without loading the server.
 */

export const TOOL_PRESETS = ["worker", "reviewer", "orchestrator", "pm", "exec", "all"] as const;
export type ToolPreset = (typeof TOOL_PRESETS)[number];

export const DEFAULT_TOOL_PRESET: ToolPreset = "all";

/**
 * Preset -> tool names. Derived from what each role does (server instructions
 * and the role prompts):
 * - worker: claims and delivers tasks (`agent_work`), reads and files issues,
 *   opens PRs, checks its attention feed (`insights`).
 * - reviewer: reviews work (`agent_work` submit/review actions) and PRs.
 * - orchestrator: runs the fleet (`agent_manage`, `system` for doctor/policy),
 *   shapes the backlog (`manage_issues`, `manage_sprints`), reads the PRs behind
 *   stuck reviews (`manage_prs`) and the decision briefs (`analytics`: capacity,
 *   assignment_plan, agent_scorecards, critical_path, bottlenecks, inflight_etas,
 *   policy_vs_actual).
 * - pm: plans and reports: projects, issues, milestones, sprints, labels,
 *   releases, status updates, analytics and the AI planning tools; reads PRs for
 *   release readiness (`manage_prs`) and owns capacity and budget calls (`agent_manage`).
 * - exec: reads outcomes: analytics, milestones, sprints, releases, status
 *   updates and AI planning for risk/roadmap questions; reads the PRs that gate a
 *   release (`manage_prs`). Deliberately lean: no `manage_issues` or `agent_manage`;
 *   spend and blockers come from the analytics briefs (`exec_summary`, `critical_path`).
 *
 * Closure invariant (role-preset-references.test.ts): every call a brief, an insight
 * or a prompt recommends to a role names a tool in that role's preset. A tool added
 * to a preset must be one the role's recommendations need; a call that a role cannot
 * send is rerouted or dropped, never left dangling.
 * The AI tools are listed for pm/exec whether or not a provider is configured:
 * without one they answer `meta.degraded` instead of failing.
 */
export const PRESET_TOOLS: Record<Exclude<ToolPreset, "all">, readonly string[]> = {
  worker: ["agent_work", "insights", "manage_issues", "manage_prs", "discover_tools"],
  reviewer: ["agent_work", "manage_prs", "insights", "discover_tools"],
  orchestrator: [
    "agent_work",
    "agent_manage",
    "insights",
    "analytics",
    "manage_issues",
    "manage_prs",
    "manage_sprints",
    "discover_tools",
    "system",
  ],
  pm: [
    "insights",
    "analytics",
    "manage_project",
    "manage_issues",
    "manage_prs",
    "agent_manage",
    "manage_milestones",
    "manage_sprints",
    "manage_labels",
    "manage_releases",
    "manage_status_updates",
    "ai_generate",
    "ai_analyze",
    "ai_plan",
    "discover_tools",
  ],
  exec: [
    "insights",
    "analytics",
    "manage_prs",
    "manage_milestones",
    "manage_sprints",
    "manage_releases",
    "manage_status_updates",
    "ai_plan",
    "discover_tools",
  ],
};

/** The preset named `value`, or undefined when it is not one of `TOOL_PRESETS`. */
export function parseToolPreset(value: string | null | undefined): ToolPreset | undefined {
  const name = value?.trim();
  return (TOOL_PRESETS as readonly string[]).includes(name ?? "")
    ? (name as ToolPreset)
    : undefined;
}

/** Whether a connection with `preset` lists `toolName`. */
export function presetAllows(preset: ToolPreset, toolName: string): boolean {
  return preset === "all" || PRESET_TOOLS[preset].includes(toolName);
}
