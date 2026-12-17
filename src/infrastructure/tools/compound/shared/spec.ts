import { z } from "zod";
import { type ActionEffect, ActionRefusalSchema } from "../../../../domain/contract";
import type { CompoundToolDef, CompoundToolGroup } from "../compound-tool-definitions";

/**
 * Per-action tool specs (ADR-015). A compound tool is defined by one
 * `ActionSpec` per action; its input schema, its action list, the effect of
 * each action (read-only mode, audit) and its `discover_tools` entry are all
 * derived from that one list, so they cannot drift apart.
 *
 * ```ts
 * const list = defineAction({
 *   name: "list",
 *   effect: "read",
 *   summary: "List labels, newest page first",
 *   input: z.strictObject({ limit: z.number().int().min(1).max(100).default(100) }),
 * });
 * export const manageLabelsTool = defineSpecTool("manage_labels", [list, create] as const);
 * ```
 */
export interface ActionSpec<
  N extends string = string,
  I extends z.ZodType = z.ZodObject<z.ZodRawShape, z.core.$strict>,
> {
  readonly name: N;
  readonly effect: ActionEffect;
  /** One line, outcome first: what the caller gets, not how it is done. */
  readonly summary: string;
  /** Parameters of this action, WITHOUT `action` (added by `defineSpecTool`). Must be `z.strictObject`. */
  readonly input: I;
  /**
   * Shape of a successful result (the bare value, or the `{ok, data, nextActions}` outcome the
   * executor returns). The tool's full output contract is the union of its actions' outputs and the
   * refusal envelope (`ActionRefusalSchema`): every result is validated against it before it is
   * returned, and `discover_tools` returns each action's own schema. `tools/list` lists only the
   * result envelope.
   */
  readonly output?: z.ZodType;
  /**
   * `false` keeps a required `projectId` required even when the server has a default project
   * (`PROJECT_ID`): for an action where it names something other than the project to work in.
   * `"service"` declares `projectId` optional and leaves the default to the action's service, which
   * applies `PROJECT_ID` only after it has identified who is calling (an unknown agent is then
   * answered as unknown, not asked for a project); a recommended follow-up may still omit it.
   */
  readonly projectDefault?: false | "service";
}

export type AnyActionSpec = ActionSpec<string, z.ZodType>;

/** The validated argument union of a spec list: `{action: "list", ...} | {action: "create", ...}`. */
export type SpecArgs<S extends readonly AnyActionSpec[]> = {
  [K in keyof S]: S[K] extends ActionSpec<infer N, infer I> ? { action: N } & z.output<I> : never;
}[number];

/** What a caller may send (defaulted parameters optional): the type of a `nextAction` call. */
export type SpecInput<S extends readonly AnyActionSpec[]> = {
  [K in keyof S]: S[K] extends ActionSpec<infer N, infer I> ? { action: N } & z.input<I> : never;
}[number];

export interface SpecTool<S extends readonly AnyActionSpec[] = readonly AnyActionSpec[]> {
  readonly name: string;
  readonly specs: S;
  /** `z.discriminatedUnion("action", …)`: every variant is strict and carries `action: z.literal(name)`. */
  readonly schema: z.ZodType<SpecArgs<S>>;
  /**
   * Actions whose `projectId` the server fills from `PROJECT_ID` when omitted (or refuses with
   * `PROJECT_REQUIRED`): those that require it and are neither destructive nor opted out. The schema
   * publishes it optional there; the dispatcher resolves it before validation, so executors still
   * receive a `projectId`.
   */
  readonly projectDefaulted: ReadonlySet<string>;
  /** Actions whose `projectId` a recommended follow-up call may omit: {@link projectDefaulted} plus the `"service"` ones. */
  readonly projectOmissible: ReadonlySet<string>;
}

const shapeOf = (spec: AnyActionSpec): Record<string, z.ZodType> =>
  (spec.input as z.ZodObject).shape as Record<string, z.ZodType>;

const defaultsProject = (spec: AnyActionSpec): boolean => {
  const projectId = shapeOf(spec).projectId;
  return (
    projectId !== undefined &&
    !projectId.isOptional() &&
    spec.projectDefault === undefined &&
    spec.effect !== "destructive"
  );
};

/** The parameters a caller sees: the declared ones, with a defaultable `projectId` made optional. */
const callerShapeOf = (spec: AnyActionSpec): Record<string, z.ZodType> => {
  const shape = shapeOf(spec);
  if (!defaultsProject(spec)) return shape;
  const described = shape.projectId.description;
  return {
    ...shape,
    projectId: shape.projectId
      .optional()
      .describe(`${described ? `${described}; ` : ""}omit to use the server's PROJECT_ID`),
  };
};

/** Declares one action; checks the conventions at module load, so a violation fails every test run. */
export function defineAction<const N extends string, I extends z.ZodObject<z.ZodRawShape>>(
  spec: ActionSpec<N, I>
): ActionSpec<N, I> {
  if (!/^[a-z][a-z0-9_]*$/.test(spec.name)) {
    throw new Error(`Action name '${spec.name}' must be snake_case.`);
  }
  if (spec.summary.trim() === "" || /\n/.test(spec.summary)) {
    throw new Error(`Action '${spec.name}' needs a one-line summary.`);
  }
  if ("action" in spec.input.shape) {
    throw new Error(`Action '${spec.name}': 'action' is added by defineSpecTool; remove it.`);
  }
  if (spec.projectDefault === "service" && !shapeOf(spec).projectId?.isOptional()) {
    throw new Error(`Action '${spec.name}': projectDefault "service" needs an optional projectId.`);
  }
  if (spec.input._zod.def.catchall?._zod.def.type !== "never") {
    throw new Error(`Action '${spec.name}': input must be z.strictObject({...}).`);
  }
  return spec;
}

export function defineSpecTool<const S extends readonly AnyActionSpec[]>(
  name: string,
  specs: S
): SpecTool<S> {
  const names = specs.map((s) => s.name);
  if (specs.length === 0 || new Set(names).size !== names.length) {
    throw new Error(`Tool '${name}' needs at least one action and unique action names.`);
  }
  const variants = specs.map((spec) =>
    z.strictObject({ action: z.literal(spec.name), ...callerShapeOf(spec) }).describe(spec.summary)
  );
  const schema = z.discriminatedUnion(
    "action",
    variants as unknown as [(typeof variants)[number], ...(typeof variants)[number][]]
  );
  return {
    name,
    specs,
    schema: schema as unknown as z.ZodType<SpecArgs<S>>,
    projectDefaulted: new Set(specs.filter(defaultsProject).map((s) => s.name)),
    projectOmissible: new Set(
      specs.filter((s) => defaultsProject(s) || s.projectDefault === "service").map((s) => s.name)
    ),
  };
}

/**
 * The tool's published output schema: what any of its actions may return, or a refusal.
 * A result carries no action name, so the variants are a plain union (JSON Schema `anyOf`);
 * actions that share an output schema contribute it once. An action without `output` is a
 * defect, not a gap to paper over with a loose object.
 */
export function outputSchemaOf(tool: SpecTool): z.ZodType {
  const variants = new Set<z.ZodType>();
  for (const spec of tool.specs) {
    if (!spec.output) throw new Error(`${tool.name}.${spec.name} declares no output schema.`);
    variants.add(spec.output);
  }
  variants.add(ActionRefusalSchema);
  return z.union([...variants] as [z.ZodType, z.ZodType, ...z.ZodType[]]);
}

export function actionsOf(tool: SpecTool): string[] {
  return tool.specs.map((s) => s.name);
}

export function specOf(tool: SpecTool, action: string): AnyActionSpec | undefined {
  return tool.specs.find((s) => s.name === action);
}

export function effectOf(tool: SpecTool, action: string): ActionEffect | undefined {
  return specOf(tool, action)?.effect;
}

/**
 * The effect a next-action advertises for one concrete call. It is the target
 * action's declared effect, except that a call with `dryRun: true` is a
 * `read`: it plans and changes nothing (the dispatcher already treats it as
 * non-mutating). This is the one place that rule lives; ADR-015.
 */
export function effectOfCall(
  declared: ActionEffect,
  args: Record<string, unknown> | undefined
): ActionEffect {
  return args?.dryRun === true ? "read" : declared;
}

/** `{action: effect}` for every action of the tool. */
export function effectsOf(tool: SpecTool): Record<string, ActionEffect> {
  return Object.fromEntries(tool.specs.map((s) => [s.name, s.effect]));
}

/** One action as `discover_tools` shows it. */
export interface ActionDescription {
  action: string;
  effect: ActionEffect;
  summary: string;
  required: string[];
  optional: string[];
}

export function describeActions(tool: SpecTool): ActionDescription[] {
  return tool.specs.map((spec) => {
    const shape = callerShapeOf(spec);
    const keys = Object.keys(shape);
    return {
      action: spec.name,
      effect: spec.effect,
      summary: spec.summary,
      required: keys.filter((k) => !shape[k].isOptional()),
      optional: keys.filter((k) => shape[k].isOptional()),
    };
  });
}

/** The MCP tool definition of a spec tool: effects, annotations and schema all come from the specs. */
export function specToolDefinition(
  tool: SpecTool,
  meta: {
    title: string;
    description: string;
    group: CompoundToolGroup;
    idempotent?: boolean;
  }
): CompoundToolDef {
  const effects = tool.specs.map((s) => s.effect);
  return {
    name: tool.name,
    title: meta.title,
    description: meta.description,
    schema: tool.schema,
    outputSchema: outputSchemaOf(tool),
    actionEffects: effectsOf(tool),
    projectDefaulted: tool.projectDefaulted,
    annotations: {
      readOnlyHint: effects.every((e) => e === "read"),
      destructiveHint: effects.includes("destructive"),
      idempotentHint: meta.idempotent ?? false,
      openWorldHint: true,
    },
    group: meta.group,
  };
}

const typeName = (value: unknown): string =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

const valueAt = (root: unknown, path: ReadonlyArray<PropertyKey>): unknown =>
  path.reduce<unknown>(
    (node, key) =>
      node !== null && typeof node === "object"
        ? (node as Record<PropertyKey, unknown>)[key]
        : undefined,
    root
  );

/**
 * A caller-readable explanation of why `args` do not satisfy the tool's schema,
 * or undefined when they do. Names unknown parameters together with the valid
 * ones for that action, missing required parameters, and wrong types with the
 * expected one. `args.action` must already be one of the tool's actions.
 */
export function explainInvalidCall(tool: SpecTool, args: unknown): string | undefined {
  const parsed = tool.schema.safeParse(args);
  if (parsed.success) return undefined;
  const action = (args as { action: string }).action;
  const spec = specOf(tool, action);
  const description = spec ? describeActions({ ...tool, specs: [spec] })[0] : undefined;
  const valid = description ? [...description.required, ...description.optional] : [];

  const lines: string[] = [];
  for (const issue of parsed.error.issues) {
    if (issue.code === "unrecognized_keys") {
      const keys = issue.keys.map((k) => `'${k}'`).join(", ");
      lines.push(
        `Unknown parameter ${keys}. Valid parameters for ${tool.name}.${action}: ${valid.join(", ") || "(none)"}.`
      );
      continue;
    }
    const name = issue.path.join(".");
    const received = valueAt(args, issue.path);
    if (issue.code === "invalid_type" && received === undefined) {
      lines.push(`Missing required parameter '${name}'.`);
    } else if (issue.code === "invalid_type") {
      lines.push(`Parameter '${name}' must be ${issue.expected}, received ${typeName(received)}.`);
    } else {
      lines.push(`Parameter '${name}' is invalid: ${issue.message}`);
    }
  }
  return `Invalid arguments for ${tool.name} action '${action}'.\n- ${lines.join("\n- ")}`;
}
