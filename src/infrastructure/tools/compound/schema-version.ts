/**
 * Semver per compound tool's input contract.
 *
 * Bump rules: additive optional fields/enum values => minor; removed or
 * renamed fields, narrowed types, new required fields => major; description-only
 * or cosmetic changes => patch. After bumping, run `npm run schema:snapshot`
 * to refresh src/__tests__/unit/infrastructure/tools/fixtures/compound-schema-snapshot.json.
 */
export const TOOL_SCHEMA_VERSIONS: Record<string, string> = {
  manage_project: "2.1.0",
  manage_issues: "2.1.0",
  manage_prs: "2.1.0",
  manage_milestones: "2.1.0",
  manage_sprints: "3.1.0",
  manage_labels: "2.1.0",
  manage_automation: "2.0.0",
  manage_events: "2.0.0",
  manage_status_updates: "2.0.0",
  ai_generate: "2.0.0",
  ai_analyze: "3.1.0",
  ai_plan: "3.0.0",
  agent_work: "3.0.1",
  agent_manage: "3.0.1",
  system: "3.0.0",
  discover_tools: "1.1.0",
  manage_branches: "2.1.0",
  manage_releases: "2.1.0",
  manage_workflows: "2.1.0",
  analytics: "2.0.0",
  insights: "1.0.0",
};

export function schemaVersionOf(tool: string): string {
  const version = TOOL_SCHEMA_VERSIONS[tool];
  if (!version) {
    throw new Error(
      `No schema version registered for tool "${tool}". Add it to TOOL_SCHEMA_VERSIONS in schema-version.ts.`
    );
  }
  return version;
}
