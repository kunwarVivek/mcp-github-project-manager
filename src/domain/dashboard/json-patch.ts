/**
 * Minimal RFC 6902 JSON Patch for streamed state: `add`, `remove`, `replace`.
 * {@link diffJson} produces a patch that {@link applyJsonPatch} (or any RFC 6902
 * implementation) turns the old document into the new one.
 */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonPatchOp =
  | { op: "add"; path: string; value: JsonValue }
  | { op: "replace"; path: string; value: JsonValue }
  | { op: "remove"; path: string };

function isObject(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** RFC 6901 token escaping. */
function token(key: string | number): string {
  return String(key).replaceAll("~", "~0").replaceAll("/", "~1");
}

function walk(a: JsonValue, b: JsonValue, path: string, ops: JsonPatchOp[]): void {
  if (a === b) return;
  if (Array.isArray(a) && Array.isArray(b)) {
    const shared = Math.min(a.length, b.length);
    for (let i = 0; i < shared; i++) walk(a[i], b[i], `${path}/${i}`, ops);
    // Removals go highest index first so earlier indices stay valid while applying.
    for (let i = a.length - 1; i >= shared; i--) ops.push({ op: "remove", path: `${path}/${i}` });
    for (let i = shared; i < b.length; i++)
      ops.push({ op: "add", path: `${path}/${i}`, value: b[i] });
    return;
  }
  if (isObject(a) && isObject(b)) {
    for (const key of Object.keys(a)) {
      if (!(key in b)) ops.push({ op: "remove", path: `${path}/${token(key)}` });
    }
    for (const key of Object.keys(b)) {
      const child = `${path}/${token(key)}`;
      if (key in a) walk(a[key], b[key], child, ops);
      else ops.push({ op: "add", path: child, value: b[key] });
    }
    return;
  }
  ops.push({ op: "replace", path, value: b });
}

/** Patch turning `from` into `to`; empty when they are deeply equal. Both must be JSON values. */
export function diffJson(from: JsonValue, to: JsonValue): JsonPatchOp[] {
  const ops: JsonPatchOp[] = [];
  walk(from, to, "", ops);
  return ops;
}

function resolveParent(
  doc: JsonValue,
  pointer: string
): { parent: JsonValue[] | { [key: string]: JsonValue }; key: string } {
  const parts = pointer
    .split("/")
    .slice(1)
    .map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"));
  let node: JsonValue = doc;
  for (const part of parts.slice(0, -1)) {
    const next: JsonValue | undefined = Array.isArray(node)
      ? node[Number(part)]
      : isObject(node)
        ? node[part]
        : undefined;
    if (next === undefined) throw new Error(`JSON Patch path not found: ${pointer}`);
    node = next;
  }
  if (!Array.isArray(node) && !isObject(node))
    throw new Error(`JSON Patch path not found: ${pointer}`);
  return { parent: node, key: parts[parts.length - 1] };
}

/** Applies `ops` to a copy of `doc`. Throws on a path that does not exist. */
export function applyJsonPatch<T extends JsonValue>(doc: T, ops: readonly JsonPatchOp[]): T {
  let result: JsonValue = structuredClone(doc);
  for (const op of ops) {
    if (op.path === "") {
      if (op.op === "remove") throw new Error("JSON Patch cannot remove the document root");
      result = structuredClone(op.value);
      continue;
    }
    const { parent, key } = resolveParent(result, op.path);
    if (Array.isArray(parent)) {
      const index = key === "-" ? parent.length : Number(key);
      if (!Number.isInteger(index) || index < 0 || index > parent.length) {
        throw new Error(`JSON Patch index out of range: ${op.path}`);
      }
      if (op.op === "add") parent.splice(index, 0, structuredClone(op.value));
      else if (index >= parent.length) throw new Error(`JSON Patch path not found: ${op.path}`);
      else if (op.op === "remove") parent.splice(index, 1);
      else parent[index] = structuredClone(op.value);
    } else if (op.op === "remove") {
      if (!(key in parent)) throw new Error(`JSON Patch path not found: ${op.path}`);
      delete parent[key];
    } else {
      if (op.op === "replace" && !(key in parent))
        throw new Error(`JSON Patch path not found: ${op.path}`);
      parent[key] = structuredClone(op.value);
    }
  }
  return result as T;
}
