/**
 * Deterministic values for a JSON Schema: the generic half of the fake LLM. The
 * product sends the schema of what it wants (`text.format.schema`); a kind that
 * has no hand-written answer (see kinds.ts) still gets a valid, stable one.
 *
 * Only `required` properties are filled: optional fields stay absent, so the
 * product never receives junk in a field it treats as meaningful when present.
 */

export type JsonSchema = Record<string, unknown>;

export interface Counter {
  n: number;
}

function isSchema(value: unknown): value is JsonSchema {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Resolves a local `#/definitions/x` or `#/$defs/x` reference. */
function deref(schema: JsonSchema, root: JsonSchema): JsonSchema {
  const ref = schema.$ref;
  if (typeof ref !== "string" || !ref.startsWith("#/")) return schema;
  let node: unknown = root;
  for (const part of ref.slice(2).split("/")) {
    node = isSchema(node) ? node[part] : undefined;
  }
  if (!isSchema(node)) throw new Error(`unresolvable $ref ${ref}`);
  return deref(node, root);
}

function typeOf(schema: JsonSchema): string | undefined {
  const t = schema.type;
  if (Array.isArray(t)) return t.find((x) => x !== "null") as string | undefined;
  if (typeof t === "string") return t;
  if (isSchema(schema.properties)) return "object";
  if (schema.items !== undefined) return "array";
  return undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function clamp(value: number, min: number | undefined, max: number | undefined): number {
  let out = value;
  if (min !== undefined && out < min) out = min;
  if (max !== undefined && out > max) out = max;
  return out;
}

function pickEnum(values: unknown[]): unknown {
  return values.includes("medium") ? "medium" : values[0];
}

function stringFor(key: string, schema: JsonSchema, counter: Counter): string {
  const format = schema.format;
  if (format === "date-time") return "2026-01-05T00:00:00.000Z";
  if (format === "date") return "2026-01-05";
  if (format === "uri" || format === "url") return "https://example.invalid/stub";
  counter.n += 1;
  let out: string;
  if (/(^|[a-z])Id$|^id$/.test(key)) out = `stub-${key}-${counter.n}`;
  else if (/title|name/i.test(key)) out = `Stub ${key} ${counter.n}`;
  else out = `Stub ${key}`;
  const minLength = num(schema.minLength);
  while (minLength !== undefined && out.length < minLength) out += " stub";
  return out;
}

function numberFor(key: string, schema: JsonSchema, integer: boolean): number {
  const min = num(schema.minimum) ?? num(schema.exclusiveMinimum);
  const max = num(schema.maximum) ?? num(schema.exclusiveMaximum);
  let value = max !== undefined && max <= 1 ? 0.7 : 3;
  if (/hours/i.test(key)) value = 4;
  value = clamp(value, min, max);
  if (min !== undefined && schema.exclusiveMinimum !== undefined && value <= min) value = min + 1;
  return integer ? Math.round(value) : value;
}

/** A schema-valid value, the same on every call (ids come from `counter`). */
export function generate(
  schema: JsonSchema,
  root: JsonSchema = schema,
  key = "value",
  counter: Counter = { n: 0 }
): unknown {
  const s = deref(schema, root);
  if ("const" in s) return s.const;
  if (Array.isArray(s.enum) && s.enum.length > 0) return pickEnum(s.enum);
  for (const union of [s.anyOf, s.oneOf]) {
    if (Array.isArray(union) && union.length > 0) {
      const variants = union.filter(isSchema);
      const pick = variants.find((v) => typeOf(deref(v, root)) !== "null") ?? variants[0];
      return generate(pick, root, key, counter);
    }
  }
  if (Array.isArray(s.allOf)) {
    const merged: JsonSchema = {};
    for (const part of s.allOf.filter(isSchema)) Object.assign(merged, deref(part, root));
    return generate(merged, root, key, counter);
  }

  switch (typeOf(s)) {
    case "object": {
      const properties = isSchema(s.properties) ? s.properties : {};
      const required = Array.isArray(s.required)
        ? (s.required as string[])
        : Object.keys(properties);
      const out: Record<string, unknown> = {};
      for (const name of required) {
        const child = properties[name];
        if (isSchema(child)) out[name] = generate(child, root, name, counter);
      }
      return out;
    }
    case "array": {
      const items = isSchema(s.items) ? s.items : {};
      const min = num(s.minItems) ?? 0;
      const max = num(s.maxItems);
      const count = clamp(Math.max(2, min), min, max);
      return Array.from({ length: count }, () => generate(items, root, key, counter));
    }
    case "string":
      return stringFor(key, s, counter);
    case "integer":
      return numberFor(key, s, true);
    case "number":
      return numberFor(key, s, false);
    case "boolean":
      return false;
    case "null":
      return null;
    default:
      return stringFor(key, s, counter);
  }
}

/** The property names of an object schema (empty for any other). */
export function propertyNames(schema: JsonSchema | undefined, root: JsonSchema): string[] {
  if (!schema) return [];
  const s = deref(schema, root);
  return isSchema(s.properties) ? Object.keys(s.properties) : [];
}

/** The `items` schema of an array-valued property of an object schema. */
export function itemsOf(
  schema: JsonSchema,
  root: JsonSchema,
  property: string
): JsonSchema | undefined {
  const s = deref(schema, root);
  const props = isSchema(s.properties) ? s.properties : undefined;
  const child = props?.[property];
  if (!isSchema(child)) return undefined;
  const c = deref(child, root);
  return isSchema(c.items) ? deref(c.items, root) : undefined;
}
