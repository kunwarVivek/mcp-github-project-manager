import { type ZodTypeAny, z } from "zod";
import type { ToolAnnotations, ToolDefinition } from "../ToolValidator";
import { schemaVersionOf } from "./schema-version";
import { LISTED_OUTPUT_SCHEMA, toOutputJsonSchema } from "./shared/output-schema";
import { specToolDefinition } from "./shared/spec";
import {
  agentManageTool,
  agentWorkTool,
  aiAnalyzeTool,
  aiGenerateTool,
  aiPlanTool,
  analyticsTool,
  discoverToolsOutputSchema,
  discoverToolsSchema,
  insightsTool,
  manageAutomationTool,
  manageBranchesTool,
  manageEventsTool,
  manageIssuesTool,
  manageLabelsTool,
  manageMilestonesTool,
  manageProjectTool,
  managePrsTool,
  manageReleasesTool,
  manageSprintsTool,
  manageStatusUpdatesTool,
  manageWorkflowsTool,
  systemTool,
} from "./tools";

/**
 * The public (compound) tool surface, kept free of any executor or service
 * import so that the advertised tool list and its JSON Schemas can be produced
 * without loading the server runtime (and therefore without server
 * configuration) - e.g. by the OpenAPI generator.
 */

/** A JSON Schema document as produced by zod's converter. */
export type JsonSchema = Record<string, unknown>;

/**
 * Merge the properties of every union variant into one flat map.
 *
 * A name that several variants declare with DIFFERENT shapes is widened to the
 * union of the observed shapes (`anyOf`) instead of silently taking the first
 * one: the top level must never be stricter than the variant that actually
 * matches the call, or a valid call would be rejected before the handler runs.
 * `anyOf` of the observed shapes is a superset of each of them, so widening
 * always succeeds — a shape that cannot be represented at all is left out of
 * the top level rather than described with a lie.
 */
const mergeVariantProperties = (variants: JsonSchema[]): JsonSchema => {
  const byName = new Map<string, JsonSchema[]>();
  for (const variant of variants) {
    const properties = (variant.properties ?? {}) as Record<string, JsonSchema>;
    for (const [name, propertySchema] of Object.entries(properties)) {
      const seen = byName.get(name);
      if (seen) {
        seen.push(propertySchema);
      } else {
        byName.set(name, [propertySchema]);
      }
    }
  }

  const merged: JsonSchema = {};
  for (const [name, schemas] of byName) {
    const distinct: JsonSchema[] = [];
    for (const candidate of schemas) {
      const serialized = JSON.stringify(candidate);
      if (!distinct.some((known) => JSON.stringify(known) === serialized)) {
        distinct.push(candidate);
      }
    }

    if (distinct.length === 1) {
      merged[name] = distinct[0];
      continue;
    }

    const widened: JsonSchema = { anyOf: distinct };
    // Hoist a default only when every observed shape agrees on it, so the
    // advertised default is never a value some variant would reject.
    const defaults = distinct.map((shape) => shape.default);
    if (
      defaults.every((value) => value !== undefined) &&
      new Set(defaults.map((value) => JSON.stringify(value))).size === 1
    ) {
      widened.default = defaults[0];
    }
    merged[name] = widened;
  }

  return merged;
};

/**
 * Convert a Zod schema to JSON Schema.
 *
 * Uses zod 4's native `z.toJSONSchema()`.
 *
 * `zod-to-json-schema` silently produces an EMPTY schema for zod 4 types — it
 * returns `{ type: "object" }` with no `properties` at all rather than
 * throwing. Since the zod 3 -> 4 upgrade every tool has therefore advertised a
 * parameterless input schema, so no MCP client could discover a single tool
 * argument. The native converter emits the full schema.
 *
 * `io: "input"` matters: schemas carry `.default()`s, and the input view is
 * what a caller must satisfy (the output view marks defaulted fields required).
 * Output schemas are converted with `io: "output"` for the same reason — the
 * value the server returns does contain the defaults.
 *
 * A union (the compound tools are discriminated unions of one variant per
 * action) is published as a HYBRID: the per-action `oneOf` variants are kept,
 * so a client that understands them still gets the per-action required
 * arguments, AND every argument of every action is merged into the top-level
 * `properties`, so a client that only reads the top level (the flat shape
 * every other tool has) still sees the complete argument list. The top level
 * requires only `action`; the per-action required arguments are enforced by
 * the `oneOf` branch that matches.
 */
export const toJsonSchema = (schema: ZodTypeAny, io: "input" | "output" = "input"): JsonSchema => {
  const json = z.toJSONSchema(schema as never, {
    io,
    // Inline definitions: MCP clients expect a self-contained schema per tool.
    unrepresentable: "any",
  }) as JsonSchema;

  const variants = (json.oneOf ?? json.anyOf) as JsonSchema[] | undefined;
  if (!json.type && variants?.every((variant) => variant.type === "object")) {
    const actionValues = variants
      .map((variant) => {
        const properties = variant.properties as Record<string, { const?: unknown }> | undefined;
        return properties?.action?.const;
      })
      .filter((value): value is string => typeof value === "string");

    const merged = mergeVariantProperties(variants);
    // The discriminator is published as an enum of every action, not as the
    // per-variant `const`.
    delete merged.action;

    const actionRequired = variants.some((variant) => {
      const required = variant.required as string[] | undefined;
      return Array.isArray(required) && required.includes("action");
    });

    return {
      ...json,
      type: "object",
      properties: {
        ...merged,
        ...(actionValues.length ? { action: { type: "string", enum: actionValues } } : {}),
      },
      required: actionRequired ? ["action"] : [],
    };
  }

  return json;
};

/**
 * Capability groups for compound tools.
 * Control which groups are exposed via MCP_TOOL_GROUPS env var.
 */
export type CompoundToolGroup = "core" | "ai" | "agents" | "events" | "system";

/**
 * Compound tool definition — extends ToolDefinition with a capability group tag.
 */
export interface CompoundToolDef<TInput = unknown, TOutput = unknown>
  extends ToolDefinition<TInput, TOutput> {
  group: CompoundToolGroup;
}

export const compoundToolDefinitions: CompoundToolDef[] = [
  specToolDefinition(manageProjectTool, {
    title: "Manage Projects",
    description:
      "Manage GitHub Projects (v2): create, list, get, update, delete (dryRun previews) projects; manage readme, fields, views, items and field values; handle templates, repo/team links and collaborator roles. Use the `action` field to select the operation.",
    group: "core",
  }),
  specToolDefinition(manageIssuesTool, {
    title: "Manage Issues",
    description:
      "Manage GitHub Issues: create, list, get, update issues; search with GitHub query syntax; manage comments, drafts, sub-issues, blocking dependencies and issue types. Use the `action` field to select the operation.",
    group: "core",
  }),
  specToolDefinition(managePrsTool, {
    title: "Manage Pull Requests",
    description:
      "Manage Pull Requests: create, get, list, update, merge (dryRun previews) PRs; list and create reviews. Use the `action` field to select the operation.",
    group: "core",
  }),
  specToolDefinition(manageMilestonesTool, {
    title: "Manage Milestones",
    description:
      "Manage Milestones: create, list, update, delete (dryRun previews) milestones; get progress metrics; find overdue and upcoming milestones. Use the `action` field to select the operation.",
    group: "core",
  }),
  specToolDefinition(manageSprintsTool, {
    title: "Manage Sprints",
    description:
      "Manage Sprints (project iterations): create, list, update, plan and delete sprints (delete previews with dryRun, else needs confirm: true); get the current sprint, its metrics and items; assign issues or project items; read the iteration configuration and find an iteration by date. Use the `action` field to select the operation.",
    group: "core",
  }),
  specToolDefinition(manageLabelsTool, {
    title: "Manage Labels",
    description:
      "Manage repository Labels: create and list labels. Use the `action` field to select the operation.",
    group: "core",
  }),
  specToolDefinition(manageAutomationTool, {
    title: "Manage Automation",
    description:
      "Manage Project Automations: list, get and delete (dryRun previews) the automation workflows of a GitHub project. Use the `action` field to select the operation.",
    group: "core",
  }),
  specToolDefinition(manageEventsTool, {
    title: "Manage Events",
    description:
      "Manage Events: subscribe to project events, list recent events, replay events since a timestamp (CloudEvents, paged). Use the `action` field to select the operation.",
    group: "events",
  }),
  specToolDefinition(manageStatusUpdatesTool, {
    title: "Manage Status Updates",
    description:
      "Manage project Status Updates: create, list (paged) and get status updates. Use the `action` field to select the operation.",
    group: "core",
  }),
  specToolDefinition(aiGenerateTool, {
    title: "AI Generation",
    description:
      "AI-powered generation: draft, store, revise and read PRDs (a PRD is a GitHub issue), break a PRD into tasks, add features, rank next tasks, analyze complexity, expand tasks, build traceability matrices, materialize tasks as issues. Use the `action` field to select the operation.",
    group: "ai",
  }),
  specToolDefinition(aiAnalyzeTool, {
    title: "AI Analysis",
    description:
      "AI-powered analysis: enrich and triage issues (single/bulk, preview unless apply: true), structure issue text, suggest labels, detect duplicates, find related issues. Results carry `meta` (degraded/model/usage/groundedOn). Use the `action` field to select the operation.",
    group: "ai",
  }),
  specToolDefinition(aiPlanTool, {
    title: "AI Planning",
    description:
      "AI-powered planning: calculate capacity, prioritize backlog, assess risk, suggest sprint composition, generate and apply roadmaps, build roadmap visualizations. Results carry `meta` (degraded/model/usage/groundedOn). Use the `action` field to select the operation.",
    group: "ai",
  }),
  specToolDefinition(agentWorkTool, {
    title: "Agent Work",
    description:
      "Agent work operations: register agents, see an agent's own state with its next step (get_my_state), checkout/release/complete tasks, heartbeat, record work products, submit, withdraw and review (approve/reject) work, check PR status, validate work products, and get handoff context. Every result carries nextActions. Use the `action` field to select the operation.",
    group: "agents",
  }),
  specToolDefinition(agentManageTool, {
    title: "Agent Management",
    description:
      "Agent management: list/deregister agents, activity and work products (paged), what needs attention (attention) and fleet token burn (fleet_budget), budgets, stale reclaim, smart assignment, workload rebalancing, decomposition, convergence and registry cleanup (all with dryRun). Use the `action` field to select the operation.",
    group: "agents",
  }),
  specToolDefinition(systemTool, {
    title: "System",
    description:
      "System operations: health check, doctor (diagnose and fix setup), setup readiness per capability, audit query and summary, active policy. Use the `action` field to select the operation.",
    group: "system",
    idempotent: true,
  }),
  {
    name: "discover_tools",
    title: "Discover Tools",
    description:
      "Discover tools and their actions. No arguments: every domain with its tool, a one-line summary and action names. `domain`, `tool` or `action` return full detail (effects, parameters); `tool` and `action` also return each action's full output JSON Schema (tools/list lists only the result envelope); `query` searches. Available in every role preset and group, and describes tools outside yours.",
    schema: discoverToolsSchema,
    outputSchema: discoverToolsOutputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    group: "system",
  },
  specToolDefinition(insightsTool, {
    title: "Insights",
    description:
      "What needs attention, ranked for a role (exec, pm, em, orchestrator, worker, reviewer): list the top insights with ready-to-send next calls, list all, acknowledge or snooze one. Use the `action` field to select the operation.",
    group: "core",
  }),
  specToolDefinition(manageBranchesTool, {
    title: "Manage Branches",
    description:
      "Manage GitHub branch protection: get, update (merged onto current rules, dryRun previews) and delete (dryRun previews) a branch's protection rules; list repository branches. Use the `action` field to select the operation.",
    group: "core",
  }),
  specToolDefinition(manageReleasesTool, {
    title: "Manage Releases",
    description:
      "Manage GitHub Releases: create, list, get, update, delete (dryRun previews) releases; get the latest release. Use the `action` field to select the operation.",
    group: "core",
  }),
  specToolDefinition(manageWorkflowsTool, {
    title: "Manage Workflows",
    description:
      "Manage GitHub Actions Workflows: list workflows, trigger dispatch events, inspect run status and logs, list runs, and cancel runs (dryRun previews). Use the `action` field to select the operation.",
    group: "core",
  }),
  specToolDefinition(analyticsTool, {
    title: "Analytics",
    description:
      "Read-only project analytics and role briefs: sprint velocity and burndown, cycle time, throughput, project summary; milestone health, sprint health, release readiness, status update draft and sprint plan preview, each with the recommended next calls. Use the `action` field to select the report.",
    group: "core",
    idempotent: true,
  }),
];

/** The shape of one entry of the MCP `tools/list` response. */
export interface McpToolListing {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: ToolAnnotations;
  /** `{ schemaVersion }`: semver of the tool's input contract (see schema-version.ts). */
  _meta: { schemaVersion: string };
}

/**
 * The schema a client receives in `tools/list`: `toJsonSchema` without the
 * bytes that only repeat information.
 *
 * The hybrid schema states every parameter twice, once in the flat top-level
 * `properties` and again in its action's `oneOf` variant. The flat map is the
 * single full description (type, bounds, description, default). A variant keeps
 * what only it knows: its action, its required parameters, its summary and the
 * exact parameter names it accepts (`additionalProperties: false`), so the
 * protocol-level validation of required and unknown arguments is unchanged;
 * each parameter's value schema is the top-level one. The `$schema` marker is
 * dropped: the dialect is fixed by the MCP spec.
 *
 * The contract hash in the schema snapshot is computed from `toJsonSchema`,
 * not from this presentation.
 */
export const toListingSchema = (schema: JsonSchema): JsonSchema => {
  const { $schema: _dialect, ...rest } = schema;
  const variants = rest.oneOf as JsonSchema[] | undefined;
  if (!variants) {
    return rest;
  }
  return {
    ...rest,
    oneOf: variants.map((variant) => {
      const properties = (variant.properties ?? {}) as Record<string, JsonSchema>;
      return {
        type: "object",
        properties: Object.fromEntries(
          Object.entries(properties).map(([name, shape]) => [name, name === "action" ? shape : {}])
        ),
        required: variant.required,
        additionalProperties: variant.additionalProperties,
        ...(variant.description ? { description: variant.description } : {}),
      };
    }),
  };
};

/** Convert a compound tool definition to its `tools/list` entry. */
export function toMcpTool(tool: CompoundToolDef): McpToolListing {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: toListingSchema(toJsonSchema(tool.schema)),
    // Only the result envelope is listed; the full per-action schema is `fullOutputSchemaOf`.
    outputSchema: tool.outputSchema ? LISTED_OUTPUT_SCHEMA : undefined,
    annotations: tool.annotations,
    _meta: { schemaVersion: schemaVersionOf(tool.name) },
  };
}

const fullOutputSchemas = new Map<string, JsonSchema>();

/**
 * The full output contract of a tool: the union of its actions' output schemas and the refusal
 * envelope. The server validates every result against it; `tools/list` shows only the envelope.
 */
export function fullOutputSchemaOf(toolName: string): JsonSchema | undefined {
  let schema = fullOutputSchemas.get(toolName);
  if (schema === undefined) {
    const output = compoundToolDefinitions.find((t) => t.name === toolName)?.outputSchema;
    if (!output) return undefined;
    schema = toOutputJsonSchema(output);
    fullOutputSchemas.set(toolName, schema);
  }
  return schema;
}
