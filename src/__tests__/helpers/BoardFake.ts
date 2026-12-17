import { vi } from "vitest";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import type { ProjectIssueItem } from "../../infrastructure/github/repositories/GitHubProjectItemRepository";
import { FakeGitHub } from "./FakeGitHub";

/**
 * A stateful GitHub Projects v2 board behind `factory.graphql`, for tests that
 * need the claim path end to end: the pool read, the `agent_*` field writes
 * and clears, the fresh item read and the per-issue item lookups. Together with
 * {@link FakeGitHub} (the registry branch with sha compare-and-swap) it lets a
 * test run the real `AgentStore` and `TaskCheckoutService` against GitHub-like
 * state and interleave two agents.
 *
 * Fields are plain strings: `agent_claimed_by`, `agent_claimed_at`, `agent_started_at`,
 * `agent_heartbeat_at` (text) and `agent_status` (single select name).
 */

const FIELD_IDS: Record<string, string> = {
  "f-claimed-by": "agent_claimed_by",
  "f-claimed-at": "agent_claimed_at",
  "f-started-at": "agent_started_at",
  "f-heartbeat-at": "agent_heartbeat_at",
  "f-progress": "agent_progress",
  "f-status": "agent_status",
};

const STATUS_OPTIONS = ["unclaimed", "in_progress", "review", "completed", "blocked"];

/** The most nodes GitHub returns for one connection request: a larger `first` is an error. */
const POOL_PAGE_LIMIT = 100;

const LIST_FIELDS_RESPONSE = {
  node: {
    fields: {
      nodes: [
        { id: "f-claimed-by", name: "agent_claimed_by", dataType: "TEXT" },
        { id: "f-claimed-at", name: "agent_claimed_at", dataType: "TEXT" },
        { id: "f-started-at", name: "agent_started_at", dataType: "TEXT" },
        {
          id: "f-status",
          name: "agent_status",
          dataType: "SINGLE_SELECT",
          options: STATUS_OPTIONS.map((name) => ({ id: `opt-${name}`, name })),
        },
        { id: "f-heartbeat-at", name: "agent_heartbeat_at", dataType: "TEXT" },
        { id: "f-progress", name: "agent_progress", dataType: "NUMBER" },
      ],
    },
  },
};

export interface BoardItemSeed {
  id: string;
  projectId: string;
  /** Field values by field name, e.g. `{ agent_status: "review" }`. */
  fields?: Record<string, string>;
}

export interface BoardIssueSeed {
  number: number;
  title?: string;
  body?: string;
  createdAt?: string;
  labels?: string[];
  /** Native `blockedBy` edges to OPEN issues. */
  openBlockers?: number[];
  /** Native issue type name (`Epic`, `Task`, ...). */
  issueType?: string;
  /** Sub-issues of this issue that are still open (it is then a container, not a task). */
  openSubIssues?: number;
  /** The issue's board items; one per board it is tracked on. */
  items: BoardItemSeed[];
}

interface BoardIssue extends Required<Omit<BoardIssueSeed, "items" | "issueType">> {
  issueType?: string;
  id: string;
  items: Array<Required<BoardItemSeed>>;
}

export class BoardFake {
  private readonly issues = new Map<number, BoardIssue>();
  private mutationFailure: Error | undefined;
  private poolGate: { target: number; arrived: Array<() => void> } | undefined;
  /** Field writes in order, for assertions on what was (not) touched. */
  readonly writes: Array<{ itemId: string; field: string; value: string | null }> = [];
  /** Every field-write request (one GraphQL document each), for round-trip assertions. */
  readonly batches: string[] = [];

  /** Where the registry's head read and `createCommitOnBranch` go: the registry branch lives on the fake repository, not the board. */
  private repository: FakeGitHub | undefined;

  readonly graphql = vi.fn(async (query: string, vars: Record<string, unknown> = {}) =>
    (FakeGitHub.isCommitOnBranch(query) || FakeGitHub.isHeadRead(query)) && this.repository
      ? this.repository.graphql(query, vars)
      : this.handle(query, vars)
  );

  addIssue(seed: BoardIssueSeed): void {
    this.issues.set(seed.number, {
      id: `I_${seed.number}`,
      number: seed.number,
      title: seed.title ?? `Task ${seed.number}`,
      body: seed.body ?? "",
      createdAt: seed.createdAt ?? "2026-01-01T00:00:00Z",
      labels: seed.labels ?? [],
      openBlockers: seed.openBlockers ?? [],
      issueType: seed.issueType,
      openSubIssues: seed.openSubIssues ?? 0,
      items: seed.items.map((item) => ({ ...item, fields: { ...(item.fields ?? {}) } })),
    });
  }

  /** Take an issue off the board, as if it were archived or deleted: later items move up. */
  removeIssue(number: number): void {
    this.issues.delete(number);
  }

  /** Current value of a field on an item (`undefined` when unset). */
  field(itemId: string, name: string): string | undefined {
    return this.findItem(itemId)?.fields[name];
  }

  /** Make every field write fail with `failure` until cleared (`undefined`). */
  rejectMutations(failure: Error | undefined): void {
    this.mutationFailure = failure;
  }

  /** Set a field value directly, as if another writer had changed the board. */
  setField(itemId: string, name: string, value: string): void {
    const item = this.findItem(itemId);
    if (!item) throw new Error(`no board item ${itemId}`);
    item.fields[name] = value;
  }

  /** The project's issues as `listAllIssueItems` reports them. */
  projectIssueItems(projectId: string): ProjectIssueItem[] {
    return [...this.issues.values()].flatMap((issue) =>
      issue.items
        .filter((item) => item.projectId === projectId)
        .map((item) => ({
          itemId: item.id,
          number: issue.number,
          title: issue.title,
          state: "OPEN",
          body: issue.body,
          labels: issue.labels,
          ...(issue.issueType ? { issueType: issue.issueType } : {}),
          openSubIssues: issue.openSubIssues,
          claimedBy: item.fields.agent_claimed_by,
          agentStatus: item.fields.agent_status,
        }))
    );
  }

  /** Hold every project pool read until `count` of them are in flight, then release them together. */
  holdPoolReads(count: number): void {
    this.poolGate = { target: count, arrived: [] };
  }

  private findItem(itemId: string) {
    for (const issue of this.issues.values()) {
      const item = issue.items.find((candidate) => candidate.id === itemId);
      if (item) return item;
    }
    return undefined;
  }

  private fieldNodes(fields: Record<string, string>) {
    return Object.entries(fields).map(([name, value]) =>
      name === "agent_status" ? { field: { name }, name: value } : { field: { name }, text: value }
    );
  }

  private itemNode(item: Required<BoardItemSeed>) {
    return {
      id: item.id,
      project: { id: item.projectId },
      fieldValues: { nodes: this.fieldNodes(item.fields) },
    };
  }

  private async handle(query: string, vars: Record<string, unknown>): Promise<unknown> {
    const itemId = typeof vars.itemId === "string" ? vars.itemId : undefined;

    if (this.mutationFailure && /(update|clear)ProjectV2ItemFieldValue/.test(query)) {
      throw this.mutationFailure;
    }
    // Field writes: one mutation per request (`$fieldId`/`$value`) or a batched document
    // (`$f0`/`$v0`, ...). Both reduce to an ordered list of set/clear operations.
    if (itemId && /(update|clear)ProjectV2ItemFieldValue/.test(query)) {
      this.batches.push(query);
      for (const op of query.matchAll(
        /(update|clear)ProjectV2ItemFieldValue\(input: \{[^}]*?fieldId: \$(\w+)/g
      )) {
        const fieldVar = op[2] as string;
        const field = FIELD_IDS[String(vars[fieldVar])];
        const item = this.findItem(itemId);
        if (!field || !item) continue;
        if (op[1] === "clear") {
          delete item.fields[field];
          this.writes.push({ itemId, field, value: null });
          continue;
        }
        const raw = fieldVar === "fieldId" ? vars.value : vars[`v${fieldVar.slice(1)}`];
        const value = field === "agent_status" ? String(raw).replace(/^opt-/, "") : String(raw);
        item.fields[field] = value;
        this.writes.push({ itemId, field, value });
      }
      return {};
    }

    // The project's items (checkout pool).
    const asked = /items\(first: (\d+)/.exec(query);
    if (asked && typeof vars.projectId === "string") {
      const first = Number(asked[1]);
      if (first > POOL_PAGE_LIMIT) {
        throw new Error(
          `Requesting ${first} records on the \`items\` connection exceeds the \`first\` limit of ${POOL_PAGE_LIMIT} records.`
        );
      }
      const gate = this.poolGate;
      if (gate) {
        // `Promise.withResolvers` is not in this project's TS lib target.
        await new Promise<void>((resolve) => {
          gate.arrived.push(resolve);
          if (gate.arrived.length >= gate.target) {
            this.poolGate = undefined;
            for (const release of gate.arrived) release();
          }
        });
      }
      const nodes = [...this.issues.values()].flatMap((issue) =>
        issue.items
          .filter((item) => item.projectId === vars.projectId)
          .map((item) => ({
            id: item.id,
            isArchived: false,
            content: {
              id: issue.id,
              number: issue.number,
              title: issue.title,
              body: issue.body,
              state: "OPEN",
              createdAt: issue.createdAt,
              repository: { nameWithOwner: "test-owner/test-repo" },
              labels: { nodes: issue.labels.map((name) => ({ name })) },
              milestone: null,
              blockedBy: {
                nodes: issue.openBlockers.map((number) => ({ number, state: "OPEN" })),
              },
              issueType: issue.issueType ? { name: issue.issueType } : null,
              subIssuesSummary: { total: issue.openSubIssues, completed: 0 },
              projectItems: { totalCount: issue.items.length },
            },
            fieldValues: { nodes: this.fieldNodes(item.fields) },
          }))
      );
      // A cursor names the item the previous page ended on, like GitHub's, so a page boundary that
      // moved (an item taken off the board) is visible to a caller that kept the cursor.
      const cursorOf = (node: { id: string }) => `after:${node.id}`;
      let start = 0;
      if (typeof vars.cursor === "string") {
        const after = nodes.findIndex((node) => cursorOf(node) === vars.cursor);
        if (after < 0) throw new Error(`Invalid cursor ${vars.cursor}`);
        start = after + 1;
      }
      const page = nodes.slice(start, start + first);
      const last = page[page.length - 1];
      return {
        node: {
          items: {
            nodes: page,
            pageInfo: {
              hasNextPage: start + page.length < nodes.length,
              endCursor: last ? cursorOf(last) : null,
            },
          },
        },
      };
    }

    // A project's fields.
    if (vars.projectId && itemId === undefined && vars.number === undefined) {
      return LIST_FIELDS_RESPONSE;
    }

    // One item (the fresh read that verifies a claim).
    if (itemId) {
      const item = this.findItem(itemId);
      return {
        node: item
          ? {
              project: { id: item.projectId },
              fieldValues: { nodes: this.fieldNodes(item.fields) },
            }
          : null,
      };
    }

    // Batched heartbeat read (`i0: issue(number: N) { ... }`).
    if (query.includes("i0: issue(")) {
      const repository: Record<string, unknown> = {};
      for (const match of query.matchAll(/(i\d+): issue\(number: (\d+)\)/g)) {
        const issue = this.issues.get(Number(match[2]));
        repository[match[1] as string] = issue
          ? { projectItems: { nodes: issue.items.map((item) => this.itemNode(item)) } }
          : null;
      }
      return { repository };
    }

    // One issue's board items.
    if (typeof vars.number === "number") {
      const issue = this.issues.get(vars.number);
      return {
        repository: {
          issue: issue
            ? { projectItems: { nodes: issue.items.map((item) => this.itemNode(item)) } }
            : null,
        },
      };
    }

    return {};
  }

  /** A factory over `github` (registry branch + issues) and this board. */
  factory(github: FakeGitHub): GitHubRepositoryFactory {
    this.repository = github;
    return Object.assign(github.asFactory(), {
      graphql: this.graphql,
      createProjectItemRepository: () => ({
        listAllIssueItems: async (projectId: string) => this.projectIssueItems(projectId),
      }),
    }) as unknown as GitHubRepositoryFactory;
  }
}
