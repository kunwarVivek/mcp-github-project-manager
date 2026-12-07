/** RFC 6902 JSON Patch, applied immutably: the input document is never mutated. */
export interface PatchOp {
  op: "add" | "remove" | "replace" | "move" | "copy" | "test";
  path: string;
  from?: string;
  value?: unknown;
}

export class PatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PatchError";
  }
}

type Container = Record<string, unknown> | unknown[];

function parsePointer(pointer: string): string[] {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) throw new PatchError(`invalid JSON pointer "${pointer}"`);
  return pointer
    .slice(1)
    .split("/")
    .map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function isContainer(value: unknown): value is Container {
  return typeof value === "object" && value !== null;
}

function arrayIndex(token: string, length: number, allowEnd: boolean): number {
  if (!/^(0|[1-9]\d*)$/.test(token)) throw new PatchError(`invalid array index "${token}"`);
  const index = Number(token);
  if (index > length || (index === length && !allowEnd)) {
    throw new PatchError(`array index ${index} is out of range (length ${length})`);
  }
  return index;
}

function guardKey(token: string): void {
  if (token === "__proto__") throw new PatchError('the key "__proto__" is not allowed');
}

function resolveParent(root: unknown, tokens: string[]): Container {
  let node = root;
  for (const token of tokens.slice(0, -1)) {
    if (!isContainer(node)) throw new PatchError("path goes through a non-container value");
    guardKey(token);
    node = Array.isArray(node)
      ? node[arrayIndex(token, node.length, false)]
      : (node as Record<string, unknown>)[token];
  }
  if (!isContainer(node)) throw new PatchError("path goes through a non-container value");
  return node;
}

function getAt(root: unknown, pointer: string): unknown {
  const tokens = parsePointer(pointer);
  if (tokens.length === 0) return root;
  const parent = resolveParent(root, tokens);
  const last = tokens[tokens.length - 1] as string;
  guardKey(last);
  if (Array.isArray(parent)) return parent[arrayIndex(last, parent.length, false)];
  if (!Object.hasOwn(parent, last)) throw new PatchError(`no value at "${pointer}"`);
  return (parent as Record<string, unknown>)[last];
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!isContainer(a) || !isContainer(b) || Array.isArray(a) !== Array.isArray(b)) return false;
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  return keysA.every((key) =>
    deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
  );
}

export function applyPatch<T = unknown>(document: T, operations: readonly PatchOp[]): T {
  const holder = { root: structuredClone(document) as unknown };

  const add = (pointer: string, value: unknown): void => {
    const tokens = parsePointer(pointer);
    if (tokens.length === 0) {
      holder.root = value;
      return;
    }
    const parent = resolveParent(holder.root, tokens);
    const last = tokens[tokens.length - 1] as string;
    guardKey(last);
    if (Array.isArray(parent)) {
      if (last === "-") parent.push(value);
      else parent.splice(arrayIndex(last, parent.length, true), 0, value);
    } else {
      (parent as Record<string, unknown>)[last] = value;
    }
  };

  const remove = (pointer: string): void => {
    const tokens = parsePointer(pointer);
    if (tokens.length === 0) throw new PatchError("cannot remove the document root");
    getAt(holder.root, pointer); // throws when absent
    const parent = resolveParent(holder.root, tokens);
    const last = tokens[tokens.length - 1] as string;
    if (Array.isArray(parent)) parent.splice(arrayIndex(last, parent.length, false), 1);
    else delete (parent as Record<string, unknown>)[last];
  };

  for (const operation of operations) {
    switch (operation.op) {
      case "add":
        add(operation.path, structuredClone(operation.value));
        break;
      case "remove":
        remove(operation.path);
        break;
      case "replace": {
        getAt(holder.root, operation.path); // a replace target must exist
        const tokens = parsePointer(operation.path);
        if (tokens.length === 0) {
          holder.root = structuredClone(operation.value);
        } else {
          const parent = resolveParent(holder.root, tokens);
          const last = tokens[tokens.length - 1] as string;
          if (Array.isArray(parent))
            parent[arrayIndex(last, parent.length, false)] = structuredClone(operation.value);
          else (parent as Record<string, unknown>)[last] = structuredClone(operation.value);
        }
        break;
      }
      case "move": {
        if (operation.from === undefined) throw new PatchError('"move" needs a "from" pointer');
        const value = getAt(holder.root, operation.from);
        remove(operation.from);
        add(operation.path, value);
        break;
      }
      case "copy": {
        if (operation.from === undefined) throw new PatchError('"copy" needs a "from" pointer');
        add(operation.path, structuredClone(getAt(holder.root, operation.from)));
        break;
      }
      case "test":
        if (!deepEqual(getAt(holder.root, operation.path), operation.value)) {
          throw new PatchError(`test failed at "${operation.path}"`);
        }
        break;
      default:
        throw new PatchError(`unknown patch operation "${String((operation as PatchOp).op)}"`);
    }
  }
  return holder.root as T;
}
