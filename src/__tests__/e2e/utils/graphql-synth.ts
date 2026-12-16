/**
 * Answers a GitHub GraphQL document with data of exactly the shape it selects, so an e2e stub
 * does not need one hand-written fixture per query. The document is parsed (selection sets,
 * aliases, fragments), and each selected field gets a value chosen from its name: connections
 * (`nodes`/`edges`/`pageInfo`/`totalCount`) hold one element and no next page, ids are strings,
 * counts are numbers, `*At` fields are timestamps, `is*`/`has*` fields are false.
 */

interface Field {
  name: string;
  alias: string;
  selection: Selection | undefined;
}

interface Selection {
  fields: Field[];
  /** Type names from `... on T` fragments, in order. */
  types: string[];
}

type Fragments = Map<string, Selection>;

const STAMP = "2026-01-01T00:00:00Z";
const URL_VALUE = "https://github.com/test-owner/test-repo/x/1";

class Parser {
  private pos = 0;
  readonly fragments: Fragments = new Map();
  private readonly spreads = new Map<Selection, string[]>();

  constructor(private readonly text: string) {}

  private skip(): void {
    for (;;) {
      const c = this.text[this.pos];
      if (c === undefined) return;
      if (c === "#") {
        while (this.pos < this.text.length && this.text[this.pos] !== "\n") this.pos++;
      } else if (/[\s,]/.test(c)) {
        this.pos++;
      } else return;
    }
  }

  private peek(): string | undefined {
    this.skip();
    return this.text[this.pos];
  }

  private name(): string {
    this.skip();
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.text.slice(this.pos));
    if (!m) throw new Error(`graphql-synth: name expected at ${this.pos}`);
    this.pos += m[0].length;
    return m[0];
  }

  /** Skips a balanced `(...)` or `[...]` or `{...}` group, strings included. */
  private skipGroup(): void {
    const open = this.text[this.pos] as string;
    const close = { "(": ")", "[": "]", "{": "}" }[open] as string;
    let depth = 0;
    while (this.pos < this.text.length) {
      const c = this.text[this.pos];
      if (c === '"') {
        if (this.text.startsWith('"""', this.pos)) {
          this.pos = this.text.indexOf('"""', this.pos + 3) + 3;
        } else {
          this.pos++;
          while (this.text[this.pos] !== '"') this.pos += this.text[this.pos] === "\\" ? 2 : 1;
          this.pos++;
        }
        continue;
      }
      this.pos++;
      if (c === open) depth++;
      else if (c === close && --depth === 0) return;
    }
  }

  private selectionSet(): Selection {
    this.skip();
    this.pos++; // {
    const sel: Selection = { fields: [], types: [] };
    const spreads: string[] = [];
    for (;;) {
      const c = this.peek();
      if (c === undefined || c === "}") {
        this.pos++;
        break;
      }
      if (this.text.startsWith("...", this.pos)) {
        this.pos += 3;
        const next = this.name();
        if (next === "on") {
          const type = this.name();
          this.skipDirectives();
          const inner = this.selectionSet();
          sel.types.push(type, ...inner.types);
          sel.fields.push(...inner.fields);
          spreads.push(...(this.spreads.get(inner) ?? []));
        } else {
          this.skipDirectives();
          spreads.push(next);
        }
        continue;
      }
      let name = this.name();
      const alias = name;
      if (this.peek() === ":") {
        this.pos++;
        name = this.name();
      }
      if (this.peek() === "(") this.skipGroup();
      this.skipDirectives();
      const selection = this.peek() === "{" ? this.selectionSet() : undefined;
      sel.fields.push({ name, alias, selection });
    }
    this.spreads.set(sel, spreads);
    return sel;
  }

  private skipDirectives(): void {
    while (this.peek() === "@") {
      this.pos++;
      this.name();
      if (this.peek() === "(") this.skipGroup();
    }
  }

  /** Parses every operation and fragment; returns the first operation's selection set. */
  parse(): Selection {
    let root: Selection | undefined;
    while (this.peek() !== undefined) {
      const keyword = this.name();
      if (keyword === "fragment") {
        const fragName = this.name();
        this.name(); // on
        this.name();
        this.skipDirectives();
        this.fragments.set(fragName, this.selectionSet());
      } else {
        if (/^[A-Za-z_]/.test(this.peek() ?? "")) this.name();
        if (this.peek() === "(") this.skipGroup();
        this.skipDirectives();
        const set = this.selectionSet();
        root ??= set;
      }
    }
    if (!root) throw new Error("graphql-synth: no operation");
    // Fold fragment spreads in (one level of nesting is all the repository uses; recursion-safe).
    const resolved = new Set<Selection>();
    const resolve = (sel: Selection, stack: string[]): void => {
      if (resolved.has(sel)) return;
      resolved.add(sel);
      for (const spread of this.spreads.get(sel) ?? []) {
        const frag = this.fragments.get(spread);
        if (!frag || stack.includes(spread)) continue;
        resolve(frag, [...stack, spread]);
        sel.fields.push(...frag.fields);
        sel.types.push(...frag.types);
      }
      for (const f of sel.fields) if (f.selection) resolve(f.selection, stack);
    };
    resolve(root, []);
    return root;
  }
}

const ARRAY_FIELDS: Record<string, true> = {
  options: true,
  iterations: true,
  completedIterations: true,
  reactionGroups: true,
};
const CONNECTION_MARKERS: Record<string, true> = {
  nodes: true,
  edges: true,
  pageInfo: true,
  totalCount: true,
};
const ENUMS: Record<string, string> = {
  state: "OPEN",
  dataType: "TEXT",
  type: "ISSUE",
  role: "ADMIN",
  permission: "ADMIN",
  stateReason: "COMPLETED",
  mergeStateStatus: "CLEAN",
  mergeable: "MERGEABLE",
  reviewDecision: "APPROVED",
  status: "ON_TRACK",
  layout: "BOARD_LAYOUT",
  visibility: "PUBLIC",
};
const NUMBERS =
  /^(databaseId|number|totalCount|count|position|size|cost|remaining|limit|used|nodeCount|duration|additions|deletions|changedFiles|estimate|\w+Count|\w+Number)$/;

function scalar(name: string, types: string[]): unknown {
  if (name === "__typename") return types[0] ?? "Node";
  if (name in ENUMS) return ENUMS[name];
  if (/(^|[a-z])Id$|^id$/.test(name)) return "x";
  if (NUMBERS.test(name)) return 1;
  if (/(At|On)$|^(date|startDate|resetAt)$/.test(name)) return STAMP;
  if (/(^url$|Url$|^resourcePath$)/.test(name)) return URL_VALUE;
  if (
    /^(is|has|can|viewer)[A-Z]|^(closed|merged|draft|public|template|archived|locked|enabled)$/.test(
      name
    )
  )
    return false;
  if (name === "login") return "test-owner";
  if (name === "nameWithOwner") return "test-owner/test-repo";
  return "x";
}

function build(sel: Selection | undefined, name: string, depth: number): unknown {
  if (!sel) return scalar(name, []);
  if (name === "pageInfo") {
    const out: Record<string, unknown> = {};
    for (const f of sel.fields) {
      out[f.alias] = /^has/.test(f.name) ? false : null;
    }
    return out;
  }
  const isConnection = sel.fields.some((f) => CONNECTION_MARKERS[f.name]);
  if (!isConnection && ARRAY_FIELDS[name]) return [object(sel, depth)];
  if (name === "nodes" || name === "edges") return depth > 12 ? [] : [object(sel, depth)];
  return object(sel, depth);
}

function object(sel: Selection, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of sel.fields) {
    out[f.alias] = f.selection ? build(f.selection, f.name, depth + 1) : scalar(f.name, sel.types);
  }
  // A project field that selects iteration configuration is an iteration field (the sprint
  // reads depend on it); one that selects options is a single select.
  if ("dataType" in out) {
    const names = sel.fields.map((f) => f.name);
    if (names.includes("configuration")) out.dataType = "ITERATION";
    else if (names.includes("options")) out.dataType = "SINGLE_SELECT";
  }
  if (sel.types.length > 0 && !("__typename" in out)) out.__typename = sel.types[0];
  return out;
}

/** `{data}` of the right shape for `query`, or `undefined` when the document cannot be parsed. */
export function synthesizeGraphQL(query: string): { data: Record<string, unknown> } | undefined {
  let root: Selection;
  try {
    root = new Parser(query).parse();
  } catch {
    return undefined;
  }
  return { data: object(root, 0) };
}
