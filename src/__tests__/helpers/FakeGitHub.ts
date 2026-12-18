import { createHash } from "node:crypto";
import { type Mocked, vi } from "vitest";
import type { Agent } from "../../domain/agent-orchestration-types";
import { AGENT_REGISTRY_BRANCH, AGENT_REGISTRY_FILE } from "../../domain/agent-orchestration-types";
import { GitHubApiError } from "../../domain/errors";
import { MCPErrorCode } from "../../domain/mcp-types";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import type { OctokitInstance } from "../../infrastructure/github/types";

/**
 * Shared hand-rolled fake for the narrow GitHub surface used by the agent
 * storage layer (`AgentStore`, `WorkProductStore`).
 *
 * The fake behaves like the real REST endpoints rather than like a set of
 * assertion-only mocks:
 *
 * - reads (`issues.listForRepo`, `issues.listComments`, `repos.getContent`)
 *   return a **snapshot** of the server state taken at request time;
 * - issue writes (`issues.update`, `issues.createComment`, `issues.create`)
 *   mutate the server state atomically, last write wins;
 * - git refs and contents model the Contents API: `repos.getContent` returns
 *   the blob sha of a file, and `repos.createOrUpdateFileContents` is a
 *   **compare-and-swap** — a stale `sha` is rejected with 409, exactly like
 *   GitHub, so a lost update is impossible rather than merely unlikely;
 *   `git.createRef` answers 422 "Reference already exists" to the loser of a
 *   branch-creation race;
 * - writes (`issues.update`, `repos.createOrUpdateFileContents`,
 *   `git.createRef`) can be **paused**, which lets a test interleave
 *   concurrent writers deterministically: all of them read the same state,
 *   compute their change, and only then are the writes applied — one at a
 *   time with {@link FakeGitHub.releaseOneWrite} or all at once.
 *
 * No network, no new dependencies.
 */

export interface FakeIssue {
  number: number;
  title: string;
  body: string | null;
  labels: string[];
  state: "open" | "closed";
  /** ISO timestamp of the last write; set by `issues.update`, or seeded. */
  updatedAt?: string;
}

export interface FakeComment {
  id: number;
  body: string;
  createdAt: string;
}

export interface FakeWrite {
  issueNumber: number;
  body: string;
}

/** One `repos.createOrUpdateFileContents` call, in the order the server decided it. */
export interface FakeContentWrite {
  branch: string;
  path: string;
  content: string;
  /** The blob sha the writer said it was replacing (undefined for a create). */
  replacedSha: string | undefined;
  outcome: "committed" | "conflict" | "rejected";
}

/** One `git.createRef` call, in the order the server decided it. */
export interface FakeRefCreation {
  ref: string;
  outcome: "created" | "exists";
}

export interface FakeCommentPageRequest {
  issueNumber: number;
  page: number;
  perPage: number;
}

interface ListForRepoParams {
  owner: string;
  repo: string;
  labels?: string | string[];
  state?: "open" | "closed";
  per_page?: number;
  sort?: string;
  direction?: string;
  page?: number;
}

interface GetIssueParams {
  owner: string;
  repo: string;
  issue_number: number;
}

interface CreateParams {
  owner: string;
  repo: string;
  title: string;
  body?: string;
  labels?: string[];
}

interface CreateLabelParams {
  owner: string;
  repo: string;
  name: string;
  color?: string;
  description?: string;
}

interface UpdateParams {
  owner: string;
  repo: string;
  issue_number: number;
  body: string;
}

interface ListCommentsParams {
  owner: string;
  repo: string;
  issue_number: number;
  per_page?: number;
  page?: number;
}

interface CreateCommentParams {
  owner: string;
  repo: string;
  issue_number: number;
  body: string;
}

interface GetContentParams {
  owner: string;
  repo: string;
  path: string;
  ref?: string;
}

interface PutContentParams {
  owner: string;
  repo: string;
  path: string;
  message: string;
  content: string;
  branch?: string;
  sha?: string;
}

interface CreateBlobParams {
  owner: string;
  repo: string;
  content: string;
  encoding?: string;
}

interface CreateTreeParams {
  owner: string;
  repo: string;
  base_tree?: string;
  tree: Array<{ path: string; mode: string; type: string; sha?: string; content?: string }>;
}

interface GetCommitParams {
  owner: string;
  repo: string;
  commit_sha: string;
}

interface UpdateRefParams {
  owner: string;
  repo: string;
  ref: string;
  sha: string;
  force?: boolean;
}

interface CreateCommitParams {
  owner: string;
  repo: string;
  message: string;
  tree: string;
  parents?: string[];
}

interface CreateRefParams {
  owner: string;
  repo: string;
  ref: string;
  sha: string;
}

interface GetRefParams {
  owner: string;
  repo: string;
  ref: string;
}

interface FakeCommit {
  tree: string;
  parents: string[];
  message: string;
}

/** An HTTP failure shaped like Octokit's `RequestError` (`status` + `message`). */
export class FakeHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "FakeHttpError";
  }
}

const REPOSITORY_EMPTY = "Git Repository is empty.";

function gitObjectSha(kind: string, payload: string): string {
  return createHash("sha1")
    .update(`${kind} ${Buffer.byteLength(payload)}\0${payload}`)
    .digest("hex");
}

/** The `CreateCommitOnBranchInput` the registry sends. */
export interface CommitOnBranchInput {
  branch: { repositoryNameWithOwner: string; branchName: string };
  message: { headline: string; body?: string };
  expectedHeadOid: string;
  fileChanges: { additions: Array<{ path: string; contents: string }> };
}

/** The variables of the registry's head read (`readRegistryHead`): a ref and two file paths. */
interface HeadReadVariables {
  branch: string;
  pathA: string;
  pathB: string;
}

/** The most bytes of `Blob.text` GitHub's GraphQL API returns; a longer blob is cut and flagged `isTruncated`. */
export const GRAPHQL_BLOB_TEXT_LIMIT = 512_000;

/** `Commit.file` as the head read selects it. */
export interface FakeFileEntry {
  oid: string;
  object: { byteSize: number; isTruncated: boolean; text: string };
}

/**
 * What api.github.com answers, through the executor's error mapping, when `Commit.file` names a
 * path that is not in the commit (verified against the real API): a NOT_FOUND error for the WHOLE
 * request, the files that are there dropped with it, not a `null` entry. `alias` is the alias the
 * head read gives that file.
 */
export function fileNotInCommit(path: string, alias: "a" | "b"): GitHubApiError {
  const message = `Could not resolve file for path '${path}'.`;
  return new GitHubApiError(
    `Resource not found while executing GraphQL operation: ${message}`,
    undefined,
    "NOT_FOUND",
    MCPErrorCode.RESOURCE_NOT_FOUND,
    {
      graphqlErrors: [{ type: "NOT_FOUND", message, path: ["repository", "ref", "target", alias] }],
      totalErrors: 1,
    }
  );
}

/**
 * What the registry's head read gets back: the commit the branch points at and two files of it
 * (`a`, `b`, in the order they were asked for). `ref` is `null` when the branch does not exist.
 */
export interface FakeHeadRead {
  repository: {
    ref: { target: { oid: string; a: FakeFileEntry; b: FakeFileEntry } } | null;
  };
}

export class FakeGitHub {
  /** Issues living in the fake repository. */
  readonly issues: FakeIssue[] = [];
  /** Comments per issue number. */
  readonly comments = new Map<number, FakeComment[]>();
  /** Labels created through `issues.createLabel`. */
  readonly createdLabels: string[] = [];
  /** Every `issues.update` call, in the order the server applied them. */
  readonly writes: FakeWrite[] = [];
  /** Every `issues.listComments` call, in call order. */
  readonly commentPageRequests: FakeCommentPageRequest[] = [];
  /** Every `repos.createOrUpdateFileContents` call, in the order the server decided it. */
  readonly contentWrites: FakeContentWrite[] = [];
  /** Every `git.createRef` call, in the order the server decided it. */
  readonly refCreations: FakeRefCreation[] = [];
  /** How many `repos.getContent` calls were served. */
  contentReads = 0;
  /**
   * Model GitHub's read lag: after each committed content write, the next `count` reads of that
   * path are served the blob it replaced (404 when the write created it), like a stale replica.
   */
  serveStaleReadsAfterWrite(count: number): void {
    this.staleReadCount = count;
  }
  private staleReadCount = 0;
  private readonly staleReads = new Map<string, { remaining: number; sha: string | undefined }>();

  private nextIssueNumber = 100;
  private nextCommentId = 1;
  private clock = 0;
  private objectCounter = 0;
  private writesPaused = false;
  private pendingWrites: Array<{ release: () => void }> = [];
  private pendingWriteWaiters: Array<{ target: number; resolve: () => void }> = [];

  private readonly blobs = new Map<string, string>();
  private readonly trees = new Map<string, Array<{ path: string; sha: string }>>();
  private readonly commits = new Map<string, FakeCommit>();
  private readonly branches = new Map<string, string>();
  private readonly commitBodies = new Map<string, string>();
  private contentWriteFailure: { status: number; message: string } | undefined;
  private flakyContentWrites:
    | {
        failure: { status: number; message: string };
        remaining: number;
        landed: boolean;
        afterLanding: (() => void) | undefined;
      }
    | undefined;
  private flakyCommits:
    | { failure: Error; remaining: number; landed: boolean; afterLanding: (() => void) | undefined }
    | undefined;
  private gitDataFailure: { status: number; message: string } | undefined;
  private refUpdateFailure: { status: number; message: string } | undefined;
  /** Runs on the server right before each content write is decided — a rival committing first. */
  beforeContentWrite: (() => void) | undefined;

  constructor(seedIssues: FakeIssue[] = [], options: { emptyRepository?: boolean } = {}) {
    for (const issue of seedIssues) {
      this.issues.push({ ...issue });
      this.nextIssueNumber = Math.max(this.nextIssueNumber, issue.number + 1);
    }
    if (!options.emptyRepository) {
      this.commitFiles("main", { "README.md": "# fake repository" });
    }
  }

  // -------------------------------------------------------------------------
  // Seeding helpers
  // -------------------------------------------------------------------------

  addIssue(issue: Partial<FakeIssue> & { number: number }): FakeIssue {
    const created: FakeIssue = {
      title: "Issue",
      body: "",
      labels: [],
      state: "open",
      ...issue,
    };
    this.issues.push(created);
    this.nextIssueNumber = Math.max(this.nextIssueNumber, created.number + 1);
    return created;
  }

  addComment(issueNumber: number, body: string): FakeComment {
    const list = this.comments.get(issueNumber) ?? [];
    const comment: FakeComment = {
      id: this.nextCommentId++,
      body,
      createdAt: "2026-01-01T00:00:00Z",
    };
    list.push(comment);
    this.comments.set(issueNumber, list);
    return comment;
  }

  /** Current body of an issue (empty string when the issue does not exist). */
  issueBody(issueNumber: number): string {
    return this.issues.find((issue) => issue.number === issueNumber)?.body ?? "";
  }

  /**
   * Create the registry branch with `registry.json` holding `content`
   * (agents are serialised; a string is stored verbatim, for corrupt files), and `otherFiles`
   * (path to text) beside it: `claims.json` there makes a repository that has seen a claim.
   */
  seedRegistry(content: Agent[] | string, otherFiles: Record<string, string> = {}): void {
    const text = typeof content === "string" ? content : JSON.stringify(content, null, 2);
    this.commitFiles(AGENT_REGISTRY_BRANCH, { ...otherFiles, [AGENT_REGISTRY_FILE]: text });
  }

  /** Whether a branch exists on the fake server. */
  hasBranch(name: string): boolean {
    return this.branches.has(name);
  }

  /**
   * Another process's commit on top of `branch` that sets one file (`text` as it is stored) and
   * leaves the rest of the tree alone. Synchronous, so a `beforeContentWrite` or `afterLanding`
   * hook can make the rival win at an exact point.
   */
  rivalWrite(path: string, text: string, branch: string = AGENT_REGISTRY_BRANCH): void {
    const tip = this.branches.get(branch);
    if (!tip) throw new Error(`no branch ${branch} for a rival to write on`);
    const entries = this.treeEntries(tip).filter((candidate) => candidate.path !== path);
    const tree = this.storeTree([...entries, { path, sha: this.storeBlob(text) }]);
    this.branches.set(branch, this.storeCommit({ tree, parents: [tip], message: "rival" }));
  }

  /** Raw text of a file at the tip of a branch, or `undefined`. */
  fileText(branch: string, path: string): string | undefined {
    const tip = this.branches.get(branch);
    if (!tip) return undefined;
    const entry = this.treeEntries(tip).find((candidate) => candidate.path === path);
    return entry ? this.blobs.get(entry.sha) : undefined;
  }

  /** The registry as the server holds it right now. */
  registryAgents(): Agent[] {
    const text = this.fileText(AGENT_REGISTRY_BRANCH, AGENT_REGISTRY_FILE);
    if (text === undefined)
      throw new Error("the registry branch does not exist on the fake server");
    return JSON.parse(text) as Agent[];
  }

  /** Number of commits reachable from the tip of a branch. */
  commitCount(branch: string): number {
    let count = 0;
    let cursor = this.branches.get(branch);
    while (cursor) {
      count++;
      cursor = this.commits.get(cursor)?.parents[0];
    }
    return count;
  }

  /**
   * Make every `repos.createOrUpdateFileContents` fail with `status` until
   * cleared — how a missing `contents: write` permission (403/404) or a branch
   * ruleset (409 "Repository rule violations found") shows up.
   */
  rejectContentWrites(failure: { status: number; message: string } | undefined): void {
    this.contentWriteFailure = failure;
  }

  /** Make `git.updateRef` fail with `failure` until cleared — a write dying before it becomes visible. */
  rejectRefUpdates(failure: { status: number; message: string } | undefined): void {
    this.refUpdateFailure = failure;
  }

  /**
   * Fail the next `times` `repos.createOrUpdateFileContents` calls with `failure` (a 5xx, say),
   * then behave normally. With `landed` the write is committed first and only its answer is an
   * error, as when a gateway fails after the commit; without it the write never applies. A write
   * that would conflict still answers its 409 and uses none of the `times`. `afterLanding` runs on
   * the server once a `landed` write has applied and before its answer is lost: a rival committing
   * on top before the caller reads again.
   */
  failContentWrites(
    failure: { status: number; message: string },
    options: { times: number; landed: boolean; afterLanding?: () => void }
  ): void {
    this.flakyContentWrites = {
      failure,
      remaining: options.times,
      landed: options.landed,
      afterLanding: options.afterLanding,
    };
  }

  /**
   * Fail the next `times` `createCommitOnBranch` calls with `failure` (typically a `GitHubApiError`
   * as the request executor types a 5xx or an internal GraphQL error), then behave normally. With
   * `landed` the branch has moved when the error is thrown; without it nothing was written.
   * `afterLanding` runs once a `landed` commit has applied and before its answer is lost.
   */
  failCommits(
    failure: Error,
    options: { times: number; landed: boolean; afterLanding?: () => void }
  ): void {
    this.flakyCommits = {
      failure,
      remaining: options.times,
      landed: options.landed,
      afterLanding: options.afterLanding,
    };
  }

  /**
   * Commits of a branch from the oldest to the tip, each with the paths whose
   * content it changed relative to its first parent (all paths for a root commit).
   */
  branchHistory(branch: string): Array<{ message: string; paths: string[] }> {
    const chain: FakeCommit[] = [];
    let cursor = this.branches.get(branch);
    while (cursor) {
      const commit = this.commits.get(cursor);
      if (!commit) break;
      chain.unshift(commit);
      cursor = commit.parents[0];
    }
    return chain.map((commit) => {
      const parent = commit.parents[0] ? this.commits.get(commit.parents[0]) : undefined;
      const before = new Map(
        (parent ? (this.trees.get(parent.tree) ?? []) : []).map((e) => [e.path, e.sha])
      );
      const paths = (this.trees.get(commit.tree) ?? [])
        .filter((e) => before.get(e.path) !== e.sha)
        .map((e) => e.path);
      return { message: commit.message, paths };
    });
  }

  /** Make `git.createBlob` fail until cleared — a token that cannot create the registry branch. */
  rejectGitDataWrites(failure: { status: number; message: string } | undefined): void {
    this.gitDataFailure = failure;
  }

  /** Delete a file from the tip of a branch with a new commit. */
  removeFile(branch: string, path: string): void {
    const tip = this.branches.get(branch);
    if (!tip) throw new Error(`no branch ${branch} on the fake server`);
    const entries = this.treeEntries(tip).filter((entry) => entry.path !== path);
    this.branches.set(
      branch,
      this.storeCommit({ tree: this.storeTree(entries), parents: [tip], message: `remove ${path}` })
    );
  }

  // -------------------------------------------------------------------------
  // Write gating (used to simulate concurrent writers deterministically)
  // -------------------------------------------------------------------------

  /** Hold back `issues.update`, `repos.createOrUpdateFileContents` and `git.createRef` calls. */
  pauseWrites(): void {
    this.writesPaused = true;
  }

  /**
   * Apply every pending write and resume normal writes.
   *
   * `order` controls which write reaches the server first:
   * - `"queued"`: the writer that reached the server first writes first,
   * - `"reversed"`: the writer that reached the server last writes first.
   */
  releaseWrites(order: "queued" | "reversed" = "queued"): void {
    this.writesPaused = false;
    const pending = this.pendingWrites;
    this.pendingWrites = [];
    const ordered = order === "queued" ? pending : [...pending].reverse();
    for (const entry of ordered) {
      entry.release();
    }
  }

  /**
   * Apply exactly one pending write (the `index`-th to arrive) and keep the
   * rest — and any write that arrives later — paused.
   */
  releaseOneWrite(index = 0): void {
    const [entry] = this.pendingWrites.splice(index, 1);
    if (!entry) throw new Error(`no pending write at index ${index}`);
    entry.release();
  }

  /** Resolve once `target` writes are waiting to be applied. */
  waitForPendingWrites(target: number): Promise<void> {
    if (this.pendingWrites.length >= target) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.pendingWriteWaiters.push({ target, resolve });
    });
  }

  private settlePendingWriteWaiters(): void {
    this.pendingWriteWaiters = this.pendingWriteWaiters.filter((waiter) => {
      if (this.pendingWrites.length >= waiter.target) {
        waiter.resolve();
        return false;
      }
      return true;
    });
  }

  /** Run `apply` now, or once the write is released when writes are paused. */
  private async gated<T>(apply: () => T): Promise<T> {
    if (this.writesPaused) {
      await new Promise<void>((release) => {
        this.pendingWrites.push({ release });
        this.settlePendingWriteWaiters();
      });
    }
    return apply();
  }

  // -------------------------------------------------------------------------
  // Git object model
  // -------------------------------------------------------------------------

  private isEmptyRepository(): boolean {
    return this.branches.size === 0;
  }

  private treeEntries(commitSha: string): Array<{ path: string; sha: string }> {
    const commit = this.commits.get(commitSha);
    return commit ? (this.trees.get(commit.tree) ?? []) : [];
  }

  private storeBlob(content: string): string {
    const sha = gitObjectSha("blob", content);
    this.blobs.set(sha, content);
    return sha;
  }

  private storeTree(entries: Array<{ path: string; sha: string }>): string {
    const sha = gitObjectSha("tree", JSON.stringify(entries));
    this.trees.set(sha, entries);
    return sha;
  }

  private storeCommit(commit: FakeCommit): string {
    const sha = gitObjectSha("commit", `${JSON.stringify(commit)}#${this.objectCounter++}`);
    this.commits.set(sha, commit);
    return sha;
  }

  /** Commit `files` (full tree) on top of `branch`, creating the branch when needed. */
  private commitFiles(branch: string, files: Record<string, string>): string {
    const entries = Object.entries(files).map(([path, content]) => ({
      path,
      sha: this.storeBlob(content),
    }));
    const parent = this.branches.get(branch);
    const sha = this.storeCommit({
      tree: this.storeTree(entries),
      parents: parent ? [parent] : [],
      message: "fake commit",
    });
    this.branches.set(branch, sha);
    return sha;
  }

  private static branchOf(ref: string, prefix: string): string {
    return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
  }

  // -------------------------------------------------------------------------
  // REST surface
  // -------------------------------------------------------------------------

  readonly rest = {
    issues: {
      listForRepo: async (params: ListForRepoParams) => {
        const wanted =
          params.labels === undefined
            ? []
            : Array.isArray(params.labels)
              ? params.labels
              : [params.labels];
        const state = params.state ?? "open";
        const matches = this.issues
          .filter(
            (issue) =>
              issue.state === state && wanted.every((label) => issue.labels.includes(label))
          )
          .sort((a, b) => a.number - b.number);
        const perPage = params.per_page ?? 30;
        const page = params.page ?? 1;
        return {
          data: matches.slice((page - 1) * perPage, page * perPage).map((issue) => ({
            number: issue.number,
            title: issue.title,
            body: issue.body,
            updated_at: issue.updatedAt,
          })),
        };
      },

      get: async (params: GetIssueParams) => {
        const issue = this.issues.find((candidate) => candidate.number === params.issue_number);
        if (!issue) throw new FakeHttpError(404, "Not Found");
        return {
          data: {
            number: issue.number,
            title: issue.title,
            body: issue.body,
            updated_at: issue.updatedAt,
          },
        };
      },

      create: async (params: CreateParams) => {
        const issue = this.addIssue({
          number: this.nextIssueNumber,
          title: params.title,
          body: params.body ?? "",
          labels: params.labels ?? [],
        });
        return {
          data: { number: issue.number, title: issue.title, body: issue.body },
        };
      },

      createLabel: async (params: CreateLabelParams) => {
        if (!this.createdLabels.includes(params.name)) {
          this.createdLabels.push(params.name);
        }
        return { data: { name: params.name } };
      },

      update: async (params: UpdateParams) => {
        const write: FakeWrite = { issueNumber: params.issue_number, body: params.body };
        await this.gated(() => {
          const issue = this.issues.find((candidate) => candidate.number === write.issueNumber);
          if (issue) {
            issue.body = write.body;
            issue.updatedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, ++this.clock)).toISOString();
          }
          this.writes.push(write);
        });
        return { data: { number: params.issue_number } };
      },

      listComments: async (params: ListCommentsParams) => {
        const perPage = params.per_page ?? 30;
        const page = params.page ?? 1;
        this.commentPageRequests.push({
          issueNumber: params.issue_number,
          page,
          perPage,
        });
        const all = this.comments.get(params.issue_number) ?? [];
        const start = (page - 1) * perPage;
        return {
          data: all.slice(start, start + perPage).map((comment) => ({
            id: comment.id,
            body: comment.body,
            created_at: comment.createdAt,
          })),
        };
      },

      createComment: async (params: CreateCommentParams) => {
        const comment = this.addComment(params.issue_number, params.body);
        return { data: { id: comment.id } };
      },
    },

    repos: {
      /** Newest first from `sha` back through first parents, with a commit body appended to its message. */
      listCommits: async (params: { sha: string; per_page?: number }) => {
        const out: Array<{ sha: string; commit: { message: string } }> = [];
        let cursor: string | undefined = this.branches.get(params.sha) ?? params.sha;
        while (cursor && out.length < (params.per_page ?? 30)) {
          const commit = this.commits.get(cursor);
          if (!commit) break;
          const body = this.commitBodies.get(cursor);
          out.push({
            sha: cursor,
            commit: { message: body ? `${commit.message}\n\n${body}` : commit.message },
          });
          cursor = commit.parents[0];
        }
        return { data: out };
      },
      getContent: async (params: GetContentParams) => {
        this.contentReads++;
        const branch = params.ref ?? "main";
        // A commit sha is an immutable ref: served exactly, never from a lagging replica.
        const tip = this.commits.has(branch) ? branch : this.branches.get(branch);
        const entry = tip
          ? this.treeEntries(tip).find((candidate) => candidate.path === params.path)
          : undefined;
        let served = entry;
        const lag = this.commits.has(branch) ? undefined : this.staleReads.get(params.path);
        if (lag && lag.remaining > 0) {
          lag.remaining--;
          served = lag.sha === undefined ? undefined : { path: params.path, sha: lag.sha };
        }
        const text = served ? this.blobs.get(served.sha) : undefined;
        if (!served || text === undefined) throw new FakeHttpError(404, "Not Found");

        return {
          data: {
            type: "file" as const,
            name: params.path,
            path: params.path,
            sha: served.sha,
            size: Buffer.byteLength(text),
            encoding: "base64",
            content: Buffer.from(text, "utf8").toString("base64"),
          },
        };
      },

      createOrUpdateFileContents: async (params: PutContentParams) => {
        const branch = params.branch ?? "main";
        const content = Buffer.from(params.content, "base64").toString("utf8");

        return this.gated(() => {
          this.beforeContentWrite?.();
          const record = (outcome: FakeContentWrite["outcome"]): void => {
            this.contentWrites.push({
              branch,
              path: params.path,
              content,
              replacedSha: params.sha,
              outcome,
            });
          };

          const tip = this.branches.get(branch);
          if (!tip) {
            record("rejected");
            throw new FakeHttpError(404, `Branch ${branch} not found`);
          }
          if (this.contentWriteFailure) {
            record("rejected");
            throw new FakeHttpError(
              this.contentWriteFailure.status,
              this.contentWriteFailure.message
            );
          }
          const flaky = this.flakyContentWrites;
          if (flaky && flaky.remaining > 0 && !flaky.landed) {
            flaky.remaining--;
            record("rejected");
            throw new FakeHttpError(flaky.failure.status, flaky.failure.message);
          }

          const entries = this.treeEntries(tip);
          const current = entries.find((candidate) => candidate.path === params.path);
          if (current && params.sha === undefined) {
            record("rejected");
            throw new FakeHttpError(422, 'Invalid request.\n\n"sha" wasn\'t supplied.');
          }
          if (current?.sha !== params.sha) {
            record("conflict");
            throw new FakeHttpError(409, `${params.path} does not match ${params.sha}`);
          }

          const blobSha = this.storeBlob(content);
          const nextEntries = [
            ...entries.filter((candidate) => candidate.path !== params.path),
            { path: params.path, sha: blobSha },
          ];
          const treeSha = this.storeTree(nextEntries);
          const commitSha = this.storeCommit({
            tree: treeSha,
            parents: [tip],
            message: params.message,
          });
          this.branches.set(branch, commitSha);
          if (this.staleReadCount > 0) {
            this.staleReads.set(params.path, { remaining: this.staleReadCount, sha: current?.sha });
          }
          record("committed");
          if (flaky && flaky.remaining > 0 && flaky.landed) {
            flaky.remaining--;
            flaky.afterLanding?.();
            throw new FakeHttpError(flaky.failure.status, flaky.failure.message);
          }
          return {
            data: { content: { sha: blobSha }, commit: { sha: commitSha, tree: { sha: treeSha } } },
          };
        });
      },
    },

    git: {
      getRef: async (params: GetRefParams) => {
        if (this.isEmptyRepository()) throw new FakeHttpError(409, REPOSITORY_EMPTY);
        const branch = FakeGitHub.branchOf(params.ref, "heads/");
        const tip = this.branches.get(branch);
        if (!tip) throw new FakeHttpError(404, "Not Found");
        return { data: { ref: `refs/heads/${branch}`, object: { sha: tip } } };
      },

      getCommit: async (params: GetCommitParams) => {
        const commit = this.commits.get(params.commit_sha);
        if (!commit) throw new FakeHttpError(404, "Not Found");
        return { data: { sha: params.commit_sha, tree: { sha: commit.tree } } };
      },

      updateRef: async (params: UpdateRefParams) => {
        const branch = FakeGitHub.branchOf(params.ref, "heads/");
        return this.gated(() => {
          if (this.refUpdateFailure) {
            throw new FakeHttpError(this.refUpdateFailure.status, this.refUpdateFailure.message);
          }
          const tip = this.branches.get(branch);
          if (!tip) throw new FakeHttpError(422, "Reference does not exist");
          if (!this.commits.has(params.sha)) throw new FakeHttpError(422, "Object does not exist");
          if (!params.force) {
            // Fast-forward only: the current tip must be an ancestor of the new commit.
            let cursor: string | undefined = params.sha;
            let descends = false;
            while (cursor) {
              if (cursor === tip) {
                descends = true;
                break;
              }
              cursor = this.commits.get(cursor)?.parents[0];
            }
            if (!descends) throw new FakeHttpError(422, "Update is not a fast forward");
          }
          this.branches.set(branch, params.sha);
          return { data: { ref: `refs/heads/${branch}`, object: { sha: params.sha } } };
        });
      },

      createBlob: async (params: CreateBlobParams) => {
        if (this.isEmptyRepository()) throw new FakeHttpError(409, REPOSITORY_EMPTY);
        if (this.gitDataFailure) {
          throw new FakeHttpError(this.gitDataFailure.status, this.gitDataFailure.message);
        }
        const text =
          params.encoding === "base64"
            ? Buffer.from(params.content, "base64").toString("utf8")
            : params.content;
        return { data: { sha: this.storeBlob(text) } };
      },

      createTree: async (params: CreateTreeParams) => {
        if (this.isEmptyRepository()) throw new FakeHttpError(409, REPOSITORY_EMPTY);
        if (this.gitDataFailure && params.tree.some((entry) => entry.content !== undefined)) {
          throw new FakeHttpError(this.gitDataFailure.status, this.gitDataFailure.message);
        }
        // An entry carries either the sha of an existing blob or its content (GitHub writes the blob).
        const written = params.tree.map((entry) => ({
          path: entry.path,
          sha: entry.content !== undefined ? this.storeBlob(entry.content) : (entry.sha as string),
        }));
        const base = params.base_tree ? (this.trees.get(params.base_tree) ?? []) : [];
        const entries = [
          ...base.filter((entry) => !written.some((w) => w.path === entry.path)),
          ...written,
        ];
        return { data: { sha: this.storeTree(entries) } };
      },

      createCommit: async (params: CreateCommitParams) => {
        if (this.isEmptyRepository()) throw new FakeHttpError(409, REPOSITORY_EMPTY);
        if (!this.trees.has(params.tree)) throw new FakeHttpError(422, "Tree SHA does not exist");
        const sha = this.storeCommit({
          tree: params.tree,
          parents: params.parents ?? [],
          message: params.message,
        });
        return { data: { sha } };
      },

      createRef: async (params: CreateRefParams) => {
        if (this.isEmptyRepository()) throw new FakeHttpError(409, REPOSITORY_EMPTY);
        const branch = FakeGitHub.branchOf(params.ref, "refs/heads/");
        return this.gated(() => {
          if (this.branches.has(branch)) {
            this.refCreations.push({ ref: params.ref, outcome: "exists" });
            throw new FakeHttpError(422, "Reference already exists");
          }
          if (!this.commits.has(params.sha)) throw new FakeHttpError(422, "Object does not exist");
          this.branches.set(branch, params.sha);
          this.refCreations.push({ ref: params.ref, outcome: "created" });
          return { data: { ref: params.ref, object: { sha: params.sha } } };
        });
      },
    },
  };

  /**
   * GraphQL as the agent storage layer uses it: the registry's head read (the branch head and two
   * of its files in one request) and `createCommitOnBranch`, the single-request compare-and-swap
   * commit of the registry branch. Anything else answers `{}`.
   */
  readonly graphql = vi.fn(async (query: string, variables: Record<string, unknown> = {}) => {
    if (FakeGitHub.isCommitOnBranch(query)) {
      return this.commitOnBranch(variables.input as CommitOnBranchInput);
    }
    if (FakeGitHub.isHeadRead(query))
      return this.headRead(variables as unknown as HeadReadVariables);
    return {};
  });

  /** How `createCommitOnBranch` words a lost head race: GitHub's `STALE_DATA`, or the permission-shaped form. */
  headMovedWording: "stale" | "permission" = "stale";

  /** Whether a GraphQL document is the registry's `createCommitOnBranch`. */
  static isCommitOnBranch(query: string): boolean {
    return query.includes("createCommitOnBranch");
  }

  /** Whether a GraphQL document is the registry's head read: a branch ref and files of its commit. */
  static isHeadRead(query: string): boolean {
    return query.includes("ref(qualifiedName:");
  }

  /**
   * The registry's head read as GitHub answers it: the branch's commit and each named file of it.
   * A blob over {@link GRAPHQL_BLOB_TEXT_LIMIT} bytes comes back cut off, flagged `isTruncated`,
   * with its real `byteSize`; a branch that does not exist (an empty repository has none) is a
   * `null` ref; a file the commit does not have fails the whole request ({@link fileNotInCommit}).
   */
  headRead(variables: HeadReadVariables): FakeHeadRead {
    const tip = this.branches.get(FakeGitHub.branchOf(variables.branch, "refs/heads/"));
    if (!tip) return { repository: { ref: null } };
    const entries = this.treeEntries(tip);
    const file = (path: string, alias: "a" | "b"): FakeFileEntry => {
      const entry = entries.find((candidate) => candidate.path === path);
      const text = entry ? this.blobs.get(entry.sha) : undefined;
      if (!entry || text === undefined) throw fileNotInCommit(path, alias);
      const bytes = Buffer.from(text, "utf8");
      const truncated = bytes.length > GRAPHQL_BLOB_TEXT_LIMIT;
      return {
        oid: entry.sha,
        object: {
          byteSize: bytes.length,
          isTruncated: truncated,
          text: truncated ? bytes.subarray(0, GRAPHQL_BLOB_TEXT_LIMIT).toString("utf8") : text,
        },
      };
    };
    return {
      repository: {
        ref: {
          target: { oid: tip, a: file(variables.pathA, "a"), b: file(variables.pathB, "b") },
        },
      },
    };
  }

  /**
   * `createCommitOnBranch`: the files are added on top of `expectedHeadOid` and the branch moves
   * to the new commit only while it still points there; a branch that moved answers GitHub's
   * `STALE_DATA` error. Runs through the REST git fakes, so their failure injection and write
   * gating apply to it.
   */
  async commitOnBranch(input: CommitOnBranchInput): Promise<{
    createCommitOnBranch: { commit: { oid: string } };
  }> {
    const flaky = this.flakyCommits;
    if (flaky && flaky.remaining > 0 && !flaky.landed) {
      flaky.remaining--;
      throw flaky.failure;
    }
    const head = this.commits.get(input.expectedHeadOid);
    if (!head) {
      throw new Error(`GitHub GraphQL error [NOT_FOUND]: no commit ${input.expectedHeadOid}`);
    }
    const git = this.rest.git;
    const { data: tree } = await git.createTree({
      base_tree: head.tree,
      tree: input.fileChanges.additions.map((file) => ({
        path: file.path,
        content: Buffer.from(file.contents, "base64").toString("utf8"),
      })),
    } as CreateTreeParams);
    const { data: commit } = await git.createCommit({
      message: input.message.headline,
      tree: tree.sha,
      parents: [input.expectedHeadOid],
    } as CreateCommitParams);
    if (input.message.body) this.commitBodies.set(commit.sha, input.message.body);
    try {
      await git.updateRef({
        ref: `heads/${input.branch.branchName}`,
        sha: commit.sha,
        force: false,
      } as UpdateRefParams);
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 422 && /fast.?forward|cannot be updated/i.test(String(error))) {
        if (this.headMovedWording === "permission") {
          // Seen on github.com under cross-process contention: a FORBIDDEN-typed error, worded by
          // GitHubErrorHandler as a permission failure.
          const tip = this.branches.get(input.branch.branchName);
          throw new Error(
            `Permission denied while executing GraphQL operation: is at ${tip} but expected ${input.expectedHeadOid}`
          );
        }
        throw new Error(
          `GitHub GraphQL error [STALE_DATA] at createCommitOnBranch: Expected branch to point to "${input.expectedHeadOid}" but it did not.  Pull and try again.`
        );
      }
      throw error;
    }
    if (flaky && flaky.remaining > 0 && flaky.landed) {
      flaky.remaining--;
      flaky.afterLanding?.();
      throw flaky.failure;
    }
    return { createCommitOnBranch: { commit: { oid: commit.sha } } };
  }

  /** Build a repository factory backed by this fake. */
  asFactory(): Mocked<GitHubRepositoryFactory> {
    return {
      getOctokit: vi.fn(() => ({ rest: this.rest }) as unknown as OctokitInstance),
      getConfig: vi.fn(() => ({ owner: "test-owner", repo: "test-repo" })),
      graphql: this.graphql,
    } as unknown as Mocked<GitHubRepositoryFactory>;
  }
}
