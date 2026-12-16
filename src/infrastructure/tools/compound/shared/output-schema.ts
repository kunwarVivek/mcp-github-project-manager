import { type ZodTypeAny, z } from "zod";

/** A JSON Schema document as produced by zod's converter. */
type JsonSchema = Record<string, unknown>;

/** Subschemas shorter than this are cheaper inline than as a `$ref`. */
const MIN_SHARED_BYTES = 120;

/**
 * Moves every subschema that occurs more than once into `$defs` and replaces each occurrence
 * with a `$ref`. Zod emits one schema per use, so the same entity (a summary view, `nextActions`,
 * the list envelope) is otherwise repeated for every action that returns it; the listing is
 * context a client pays for on every connection.
 *
 * Only schema positions are replaced (a `properties` map or an `enum` array never is). Also drops
 * the safe-integer bounds zod adds to every `.int()`.
 */
const shareRepeatedSubschemas = (input: JsonSchema): JsonSchema => {
  let root = input;
  const SINGLE = ["items", "additionalProperties", "propertyNames", "not", "if", "then", "else"];
  const LISTS = ["anyOf", "oneOf", "allOf", "prefixItems"];
  const MAPS = ["properties", "patternProperties", "$defs"];
  const isSchema = (v: unknown): v is JsonSchema =>
    v !== null && typeof v === "object" && !Array.isArray(v);

  const mapChildren = (node: JsonSchema, fn: (child: JsonSchema) => JsonSchema): JsonSchema => {
    const out: JsonSchema = { ...node };
    for (const key of SINGLE) if (isSchema(node[key])) out[key] = fn(node[key] as JsonSchema);
    for (const key of LISTS) {
      if (Array.isArray(node[key])) out[key] = (node[key] as JsonSchema[]).map(fn);
    }
    for (const key of MAPS) {
      if (isSchema(node[key])) {
        out[key] = Object.fromEntries(
          Object.entries(node[key] as Record<string, JsonSchema>).map(([name, child]) => [
            name,
            isSchema(child) ? fn(child) : child,
          ])
        );
      }
    }
    return out;
  };

  // zod bounds every `.int()` to the safe-integer range: 50 bytes of no information, per integer.
  const unbound = (node: JsonSchema): JsonSchema => {
    const out = mapChildren(node, unbound);
    if (out.type === "integer") {
      if (out.minimum === Number.MIN_SAFE_INTEGER) delete out.minimum;
      if (out.maximum === Number.MAX_SAFE_INTEGER) delete out.maximum;
    }
    return out;
  };
  root = unbound(root);

  const counts = new Map<string, number>();
  const count = (node: JsonSchema): JsonSchema => {
    const key = JSON.stringify(node);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    mapChildren(node, count);
    return node;
  };
  count(root);

  const names = new Map<string, string>();
  const defs: Record<string, JsonSchema> = {};
  const shared = (key: string): boolean =>
    key.length >= MIN_SHARED_BYTES && (counts.get(key) ?? 0) > 1 && !key.startsWith('{"$ref"');
  const rewrite = (node: JsonSchema): JsonSchema => {
    const key = JSON.stringify(node);
    if (!shared(key)) return mapChildren(node, rewrite);
    let name = names.get(key);
    if (name === undefined) {
      name = `s${names.size}`;
      names.set(key, name);
      defs[name] = mapChildren(node, rewrite);
    }
    return { $ref: `#/$defs/${name}` };
  };

  const { $defs: zodDefs, ...body } = root;
  const rewritten = mapChildren(body, rewrite);
  const merged = { ...(zodDefs as Record<string, JsonSchema> | undefined), ...defs };
  return Object.keys(merged).length > 0 ? { ...rewritten, $defs: merged } : rewritten;
};

/**
 * The JSON Schema a tool's results must satisfy (`outputSchema` in `tools/list`).
 *
 * The output view: a value the server returns carries its defaults, so they are required.
 * MCP requires an object at the top level, so the union of the actions' outputs (`anyOf`)
 * is published under `type: "object"`; every variant is itself an object, which the
 * contract tests check by validating real results. Repeated subschemas are published once
 * under `$defs` (`shareRepeatedSubschemas`).
 */
export const toOutputJsonSchema = (schema: ZodTypeAny): JsonSchema => {
  const json = z.toJSONSchema(schema as never, {
    io: "output",
    unrepresentable: "any",
  }) as JsonSchema;
  const shared = shareRepeatedSubschemas(json);
  return shared.type ? shared : { type: "object", ...shared };
};

/**
 * What `tools/list` publishes as every tool's `outputSchema`: the fields of the result envelope,
 * nothing per action (the per-action shapes would cost ~130 KB of context on every connection).
 * A result is either an outcome (`ok`, `code`, `data`, `failures`, `nextActions`, `state`), a
 * list (`items`, `pageInfo`, `truncated`) or a bare report; `meta` is the grounded-AI meta and
 * `replayed` marks an idempotent replay. The full per-action schema is the contract the server
 * enforces (`fullOutputSchemaOf`) and `discover_tools` returns on demand.
 */
export const LISTED_OUTPUT_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    code: { type: "string" },
    data: {},
    state: {},
    failures: { type: "array" },
    nextActions: { type: "array" },
    items: { type: "array" },
    pageInfo: {},
    truncated: { type: "boolean" },
    meta: {},
    replayed: { type: "boolean" },
  },
};
