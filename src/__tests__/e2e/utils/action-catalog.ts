import { z } from "zod";
import { specTools } from "../../../infrastructure/tools/compound/tools";
import { ToolRegistry } from "../../../infrastructure/tools/ToolRegistry";

/**
 * The catalog of the public MCP surface, derived at RUNTIME.
 *
 * The numbers the README and the docs publish (21 tools, 191 actions) are
 * only worth anything if they are checked against the code that serves the
 * requests - so nothing here is hand-written. The registry is the single
 * source of truth: `getToolsForMCP()` returns exactly the tools an MCP
 * client can call, and each compound tool's JSON Schema carries the `action`
 * enum it accepts.
 */

export interface ActionEntry {
  tool: string;
  action: string;
}

export interface ToolEntry {
  tool: string;
  /** The tool's actions; empty for meta tools such as `discover_tools`. */
  actions: string[];
}

function actionEnumOf(tool: { name: string; inputSchema: unknown }): string[] {
  const properties = (tool.inputSchema as { properties?: Record<string, { enum?: string[] }> })
    ?.properties;
  const actions = properties?.action?.enum;
  return Array.isArray(actions) ? [...actions] : [];
}

/**
 * Every (tool, action) pair the server claims to support.
 *
 * `discover_tools` has no `action` discriminator - it takes a `domain` or a
 * `query` - so it is reported as a tool with no actions rather than being
 * dropped.
 */
export function getActionCatalog(): ActionEntry[] {
  const tools = ToolRegistry.getInstance().getToolsForMCP();
  const catalog: ActionEntry[] = [];

  for (const tool of tools) {
    for (const action of actionEnumOf(tool)) {
      catalog.push({ tool: tool.name, action });
    }
  }

  return catalog;
}

/** The tools themselves, with the actions each one accepts. */
export function getToolCatalog(): ToolEntry[] {
  return ToolRegistry.getInstance()
    .getToolsForMCP()
    .map((tool) => ({ tool: tool.name, actions: actionEnumOf(tool) }));
}

/**
 * The numbers the docs publish. Kept as a constant so the test can assert
 * the docs are still true, not so the test can pass by construction: the
 * catalog itself is derived from the registry.
 */
export const PUBLISHED_SURFACE = {
  tools: 21,
  actions: 191,
} as const;

type JsonSchema = {
  const?: unknown;
  enum?: unknown[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  type?: string | string[];
  format?: string;
  minLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  minItems?: number;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
};

const FORMAT_SAMPLES: Record<string, string> = {
  "date-time": "2026-01-01T00:00:00.000Z",
  date: "2026-01-01",
  uri: "https://example.com/x",
  email: "a@example.com",
  uuid: "00000000-0000-4000-8000-000000000000",
};

function sample(schema: JsonSchema): unknown {
  if ("const" in schema) return schema.const;
  if (schema.enum) return schema.enum[0];
  const branch = schema.anyOf ?? schema.oneOf;
  if (branch) {
    return sample(branch.find((b) => b.type !== "null") ?? (branch[0] as JsonSchema));
  }
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== "null") : schema.type;
  switch (type) {
    case "string":
      return (schema.format && FORMAT_SAMPLES[schema.format]) || "x".repeat(schema.minLength ?? 1);
    case "integer":
    case "number": {
      let value =
        schema.exclusiveMinimum !== undefined ? schema.exclusiveMinimum + 1 : (schema.minimum ?? 1);
      if (schema.maximum !== undefined) value = Math.min(value, schema.maximum);
      return value;
    }
    case "boolean":
      return false;
    case "array":
      return Array.from({ length: schema.minItems ?? 0 }, () => sample(schema.items ?? {}));
    case "object": {
      const out: Record<string, unknown> = {};
      for (const key of schema.required ?? []) {
        out[key] = sample(schema.properties?.[key] ?? {});
      }
      return out;
    }
    case "null":
      return null;
    default:
      return "x";
  }
}

const STRING_CANDIDATES = ["1", "42", "2026-01-15", "2026-01-15T00:00:00.000Z", "owner/repo"];

function subSchema(root: JsonSchema, path: PropertyKey[]): JsonSchema {
  let node: JsonSchema = root;
  for (const key of path) {
    const branch = node.anyOf ?? node.oneOf;
    if (branch) node = branch.find((b) => b.type !== "null") ?? (branch[0] as JsonSchema);
    node = typeof key === "number" ? (node.items ?? {}) : (node.properties?.[String(key)] ?? {});
  }
  return node;
}

function getAt(root: unknown, path: PropertyKey[]): unknown {
  let node = root as Record<PropertyKey, unknown> | undefined;
  for (const key of path) node = node?.[key] as Record<PropertyKey, unknown> | undefined;
  return node;
}

function setAt(root: Record<string, unknown>, path: PropertyKey[], value: unknown): void {
  let node = root as Record<PropertyKey, unknown>;
  for (const key of path.slice(0, -1)) node = node[key] as Record<PropertyKey, unknown>;
  node[path[path.length - 1] as PropertyKey] = value;
}

/**
 * The smallest valid call of every action, derived from the action's own zod
 * input: only the required parameters, each set to the least value its schema
 * accepts. Constraints a JSON Schema cannot express (patterns of ids, ISO
 * dates, "one of these two") are repaired against the real schema: a rejected
 * string takes the first sample it accepts, a rejected object gains the first
 * optional property that makes it valid. Defaults are left to the schema.
 */
export function minimalArgs(tool: string, action: string): Record<string, unknown> {
  const specTool = specTools.find((t) => t.name === tool);
  const spec = specTool?.specs.find((s) => s.name === action);
  if (!specTool || !spec) return { action };
  const json = z.toJSONSchema(spec.input, { io: "input", unrepresentable: "any" }) as JsonSchema;
  const args = { action, ...(sample(json) as Record<string, unknown>) };
  const accepts = (candidate: Record<string, unknown>, path: PropertyKey[]) => {
    const parsed = specTool.schema.safeParse(candidate);
    return parsed.success || !parsed.error.issues.some((i) => i.path.join(".") === path.join("."));
  };

  for (let round = 0; round < 25; round++) {
    const parsed = specTool.schema.safeParse(args);
    if (parsed.success) break;
    const path = parsed.error.issues[0]?.path ?? [];
    if (path.length === 0) break;
    const current = getAt(args, path);
    const schema = subSchema(json, path);
    if (typeof current === "string") {
      const fix = STRING_CANDIDATES.find((c) => {
        const trial = structuredClone(args);
        setAt(trial, path, c);
        return accepts(trial, path);
      });
      if (fix === undefined) break;
      setAt(args, path, fix);
    } else if (current && typeof current === "object" && !Array.isArray(current)) {
      const fix = Object.keys(schema.properties ?? {}).find((key) => {
        if (key in current) return false;
        const trial = structuredClone(args);
        setAt(trial, [...path, key], sample(schema.properties?.[key] ?? {}));
        return accepts(trial, path);
      });
      if (fix === undefined) break;
      setAt(args, [...path, fix], sample(schema.properties?.[fix] ?? {}));
    } else break;
  }
  return args;
}

/** Required parameter names of an action; empty when it takes none. */
export function requiredParams(tool: string, action: string): string[] {
  const spec = specTools.find((t) => t.name === tool)?.specs.find((s) => s.name === action);
  if (!spec) return [];
  const json = z.toJSONSchema(spec.input, { io: "input", unrepresentable: "any" }) as JsonSchema;
  return json.required ?? [];
}
