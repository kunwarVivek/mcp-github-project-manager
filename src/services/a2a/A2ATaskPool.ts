import { randomUUID } from "node:crypto";
import { AGENT_FIELDS, WORK_PRODUCT_MARKER } from "../../domain/agent-orchestration-types";
import { WorkProductStore } from "../../infrastructure/agent/WorkProductStore";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import { type ILogger, Logger } from "../../infrastructure/logger";
import { derivePoolState, isTerminalPoolState, type PoolTaskState } from "./pool-task-state";

/** A deliverable of a task; today always a pull request. */
export interface PoolTaskArtifact {
  id: string;
  name: string;
  description?: string;
  url: string;
  /** Machine-readable detail (branch, files changed, test results) when a work product recorded it. */
  data?: Record<string, unknown>;
}

/** A pool item as the A2A adapter sees it. `number` is the canonical task id. */
export interface PoolTask {
  number: number;
  title: string;
  /** Issue URL. */
  url: string;
  contextId: string;
  state: PoolTaskState;
  /** Why the task is in `state`, for the states a client must act on. */
  statusMessage?: string;
  /** ISO time of the last change to the issue. */
  updatedAt: string;
  claimedBy?: string;
  boardStatus?: string;
  artifacts: PoolTaskArtifact[];
}

export class PoolTaskNotFoundError extends Error {
  constructor(readonly taskId: string) {
    super(`Task ${taskId} is not an item of the A2A task pool.`);
    this.name = "PoolTaskNotFoundError";
  }
}

/** The task is claimed, in review, blocked or already finished: closing it would drop live work. */
export class PoolTaskNotCancelableError extends Error {
  constructor(
    readonly taskId: string,
    readonly reason: string
  ) {
    super(`Task ${taskId} cannot be canceled: ${reason}`);
    this.name = "PoolTaskNotCancelableError";
  }
}

/** A message was sent to a task that already reached a terminal state. */
export class PoolTaskTerminalError extends Error {
  constructor(
    readonly taskId: string,
    readonly state: PoolTaskState
  ) {
    super(`Task ${taskId} is already ${state}; it accepts no further messages.`);
    this.name = "PoolTaskTerminalError";
  }
}

/** The issue was created but could not be put on the pool project; it was closed again. */
export class PoolTaskNotPooledError extends Error {
  constructor(
    readonly issueNumber: number,
    cause: string
  ) {
    super(
      `Issue #${issueNumber} was created but could not be added to the task pool project (${cause}); it was closed as not planned. Nothing was queued.`
    );
    this.name = "PoolTaskNotPooledError";
  }
}

/** A follow-up message named a context other than the task's own. */
export class PoolContextMismatchError extends Error {
  constructor(taskId: string, contextId: string) {
    super(`message.contextId "${contextId}" does not match the context of task ${taskId}.`);
    this.name = "PoolContextMismatchError";
  }
}

export class InvalidPageTokenError extends Error {
  constructor() {
    super("Invalid page token.");
    this.name = "InvalidPageTokenError";
  }
}

export interface PoolListQuery {
  pageSize: number;
  pageToken?: string;
  contextId?: string;
  state?: PoolTaskState;
  /** Only tasks changed at or after this ISO time. */
  updatedAfter?: string;
}

export interface PoolListPage {
  tasks: PoolTask[];
  /** Absent on the last page. */
  nextPageToken?: string;
  totalSize: number;
}

export interface A2ATaskPoolOptions {
  /** The pool: the project (v2 node id) whose issue items are the tasks. */
  projectId: string;
  /** Label put on every issue created through the pool. */
  label: string;
}

interface FieldValueNode {
  field?: { name: string };
  text?: string;
  name?: string;
}

interface IssueNode {
  id: string;
  number: number;
  title: string;
  body?: string | null;
  state: "OPEN" | "CLOSED";
  stateReason?: string | null;
  url: string;
  updatedAt: string;
  repository?: { nameWithOwner: string };
  comments?: { nodes: Array<{ body?: string | null; createdAt: string }> };
}

const FIELD_VALUES = `
  fieldValues(first: 20) {
    nodes {
      ... on ProjectV2ItemFieldTextValue { field { ... on ProjectV2Field { name } } text }
      ... on ProjectV2ItemFieldSingleSelectValue { field { ... on ProjectV2SingleSelectField { name } } name }
    }
  }`;

const ISSUE_FIELDS = `
  id number title body state stateReason url updatedAt
  repository { nameWithOwner }
  comments(last: 50) { nodes { body createdAt } }`;

const GET_ISSUE_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        ${ISSUE_FIELDS}
        projectItems(first: 20, includeArchived: false) {
          nodes { project { id } ${FIELD_VALUES} }
        }
      }
    }
  }`;

const LIST_ITEMS_QUERY = `
  query($projectId: ID!, $first: Int!, $after: String) {
    node(id: $projectId) {
      ... on ProjectV2 {
        items(first: $first, after: $after) {
          totalCount
          nodes {
            isArchived
            content { ... on Issue { ${ISSUE_FIELDS} } }
            ${FIELD_VALUES}
          }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }`;

const ADD_ITEM_MUTATION = `
  mutation($projectId: ID!, $contentId: ID!) {
    addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) { item { id } }
  }`;

const CONTEXT_MARKER = /<!--\s*a2a-context:\s*([^\s>]+)\s*-->/;
const REJECTION_HEADER = "## Agent Work Rejected";
const MAX_LIST_PAGE = 100;
/** Board states in which an agent (or a reviewer) holds the task. */
const HELD_STATUSES = ["in_progress", "review", "blocked"];

/** Task ids are issue numbers as digit strings (product decision); `undefined` = malformed. */
export function parsePoolTaskId(taskId: string): number | undefined {
  return /^[1-9]\d{0,14}$/.test(taskId) ? Number(taskId) : undefined;
}

function fieldText(values: FieldValueNode[], name: string): string | undefined {
  return values.find((v) => v.field?.name === name)?.text || undefined;
}

function fieldOption(values: FieldValueNode[], name: string): string | undefined {
  return values.find((v) => v.field?.name === name)?.name || undefined;
}

function latestRejection(issue: IssueNode): string | undefined {
  const comments = issue.comments?.nodes ?? [];
  for (let i = comments.length - 1; i >= 0; i--) {
    const body = comments[i]?.body;
    if (!body?.includes(REJECTION_HEADER)) continue;
    const feedback = /\*\*Feedback:\*\*\s*([\s\S]*?)(?:\n\*\*Rejected at:\*\*|$)/.exec(body)?.[1];
    return feedback?.trim() || "The reviewer rejected the work without recording feedback.";
  }
  return undefined;
}

function prUrl(issueUrl: string, prNumber: number): string {
  return issueUrl.replace(/\/issues\/\d+$/, `/pull/${prNumber}`);
}

/** Pull requests the task produced: structured work products first, completion comments second. */
function collectArtifacts(issue: IssueNode): PoolTaskArtifact[] {
  const byPr = new Map<number, PoolTaskArtifact>();
  for (const comment of issue.comments?.nodes ?? []) {
    const body = comment.body;
    if (!body) continue;
    if (body.includes(WORK_PRODUCT_MARKER)) {
      const product = WorkProductStore.parseCommentBody(body);
      if (product?.prNumber) {
        byPr.set(product.prNumber, {
          id: `pr-${product.prNumber}`,
          name: `Pull request #${product.prNumber}`,
          description: product.summary,
          url: product.prUrl ?? prUrl(issue.url, product.prNumber),
          data: {
            branch: product.branch,
            filesChanged: product.filesChanged,
            ...(product.testResults ? { testResults: product.testResults } : {}),
          },
        });
      }
      continue;
    }
    const completed = /\*\*Pull Request:\*\*\s*#(\d+)/.exec(body);
    if (completed?.[1] && body.includes("## Agent Work Completed")) {
      const pr = Number(completed[1]);
      if (!byPr.has(pr)) {
        byPr.set(pr, {
          id: `pr-${pr}`,
          name: `Pull request #${pr}`,
          url: prUrl(issue.url, pr),
        });
      }
    }
  }
  return [...byPr.values()];
}

function toPoolTask(issue: IssueNode, fields: FieldValueNode[]): PoolTask {
  const claimedBy = fieldText(fields, AGENT_FIELDS.CLAIMED_BY);
  const boardStatus = fieldOption(fields, AGENT_FIELDS.STATUS);
  const { state, message } = derivePoolState({
    issueState: issue.state,
    stateReason: issue.stateReason,
    agentStatus: boardStatus,
    claimedBy,
    reworkFeedback: latestRejection(issue),
  });
  const contextId = CONTEXT_MARKER.exec(issue.body ?? "")?.[1] ?? `task-${issue.number}`;
  return {
    number: issue.number,
    title: issue.title,
    url: issue.url,
    contextId,
    state,
    ...(message ? { statusMessage: message } : {}),
    updatedAt: issue.updatedAt,
    ...(claimedBy ? { claimedBy } : {}),
    ...(boardStatus ? { boardStatus } : {}),
    artifacts: state === "completed" ? collectArtifacts(issue) : [],
  };
}

function holdReason(task: PoolTask): string | undefined {
  if (task.claimedBy) return `it is claimed by agent ${task.claimedBy}`;
  if (task.boardStatus && HELD_STATUSES.includes(task.boardStatus)) {
    return `its board status is ${task.boardStatus.replace("_", " ")}`;
  }
  return undefined;
}

function encodePageToken(after: string | null, skip: number): string {
  return Buffer.from(JSON.stringify({ a: after, s: skip })).toString("base64url");
}

function decodePageToken(token: string | undefined): { after: string | null; skip: number } {
  if (!token) return { after: null, skip: 0 };
  try {
    const parsed: unknown = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
    if (typeof parsed === "object" && parsed !== null) {
      const { a, s } = parsed as { a?: unknown; s?: unknown };
      if ((a === null || typeof a === "string") && Number.isInteger(s) && (s as number) >= 0) {
        return { after: a, skip: s as number };
      }
    }
  } catch {
    // fall through
  }
  throw new InvalidPageTokenError();
}

/**
 * The A2A task pool: GitHub issues that are items of one project. Creating a task
 * creates the issue and puts it on the project; reading a task derives its state
 * from the issue and its `agent_*` board fields (see `derivePoolState`). Agents
 * claim, review and complete the same items through the agent tools; nothing here
 * duplicates that state.
 */
export class A2ATaskPool {
  constructor(
    private readonly factory: GitHubRepositoryFactory,
    private readonly options: A2ATaskPoolOptions,
    private readonly logger: ILogger = Logger.getInstance()
  ) {}

  /** Delegate work into the pool: create the issue, then queue it on the project. */
  async createTask(input: {
    title: string;
    body: string;
    contextId?: string;
    submitter?: string;
  }): Promise<PoolTask> {
    const { owner, repo } = this.factory.getConfig();
    const contextId = input.contextId ?? randomUUID();
    const body =
      `${input.body}\n\n---\n_Delegated through A2A${input.submitter ? ` by ${input.submitter}` : ""}._\n` +
      `<!-- a2a-context: ${contextId} -->`;
    const { data } = await this.factory.getOctokit().rest.issues.create({
      owner,
      repo,
      title: input.title,
      body,
      labels: [this.options.label],
    });
    try {
      await this.factory.graphql(ADD_ITEM_MUTATION, {
        projectId: this.options.projectId,
        contentId: data.node_id,
      });
    } catch (error) {
      await this.factory
        .getOctokit()
        .rest.issues.update({
          owner,
          repo,
          issue_number: data.number,
          state: "closed",
          state_reason: "not_planned",
        })
        .catch((closeError: unknown) =>
          this.logger.warn(`Could not close orphaned A2A issue #${data.number}`, closeError)
        );
      throw new PoolTaskNotPooledError(
        data.number,
        error instanceof Error ? error.message : String(error)
      );
    }
    return {
      number: data.number,
      title: data.title,
      url: data.html_url,
      contextId,
      state: "submitted",
      updatedAt: data.updated_at,
      artifacts: [],
    };
  }

  /** `undefined` when the issue does not exist or is not an item of the pool project. */
  async getTask(number: number): Promise<PoolTask | undefined> {
    const { owner, repo } = this.factory.getConfig();
    const response = await this.factory.graphql<{
      repository: {
        issue:
          | (IssueNode & {
              projectItems: {
                nodes: Array<{ project: { id: string }; fieldValues: { nodes: FieldValueNode[] } }>;
              };
            })
          | null;
      } | null;
    }>(GET_ISSUE_QUERY, { owner, repo, number });
    const issue = response.repository?.issue;
    if (!issue) return undefined;
    const item = issue.projectItems.nodes.find((n) => n.project.id === this.options.projectId);
    return item ? toPoolTask(issue, item.fieldValues.nodes) : undefined;
  }

  /**
   * Pool items in board order, `pageSize` at a time. The token records the GraphQL
   * cursor and how many items of that page were already served, so filtering never
   * skips or repeats a task across pages.
   */
  async listTasks(query: PoolListQuery): Promise<PoolListPage> {
    const { owner, repo } = this.factory.getConfig();
    const repoSlug = `${owner}/${repo}`.toLowerCase();
    const updatedAfter = query.updatedAfter ? Date.parse(query.updatedAfter) : undefined;
    const filtered = Boolean(query.contextId || query.state || query.updatedAfter);
    let { after, skip } = decodePageToken(query.pageToken);
    const tasks: PoolTask[] = [];
    let totalCount = 0;

    for (;;) {
      const response = await this.factory.graphql<{
        node: {
          items?: {
            totalCount: number;
            nodes: Array<{
              isArchived?: boolean;
              content: IssueNode | null;
              fieldValues: { nodes: FieldValueNode[] };
            }>;
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          };
        } | null;
      }>(LIST_ITEMS_QUERY, {
        projectId: this.options.projectId,
        first: Math.min(Math.max(query.pageSize, 1), MAX_LIST_PAGE),
        after,
      });
      const items = response.node?.items;
      if (!items) throw new Error(`Project ${this.options.projectId} not found or not accessible`);
      totalCount = items.totalCount;

      for (let i = skip; i < items.nodes.length; i++) {
        const node = items.nodes[i];
        const issue = node?.content;
        if (!node || node.isArchived || !issue?.number) continue;
        if (issue.repository?.nameWithOwner.toLowerCase() !== repoSlug) continue;
        const task = toPoolTask(issue, node.fieldValues.nodes);
        if (query.state && task.state !== query.state) continue;
        if (query.contextId && task.contextId !== query.contextId) continue;
        if (updatedAfter !== undefined && Date.parse(task.updatedAt) < updatedAfter) continue;
        if (tasks.length === query.pageSize) {
          return { tasks, nextPageToken: encodePageToken(after, i), totalSize: tasks.length };
        }
        tasks.push(task);
      }
      skip = 0;
      if (!items.pageInfo.hasNextPage || !items.pageInfo.endCursor) {
        return { tasks, totalSize: filtered ? tasks.length : totalCount };
      }
      after = items.pageInfo.endCursor;
      if (tasks.length === query.pageSize) {
        // The page was consumed exactly; the next page may still be empty after filtering,
        // which the client discovers by following the token.
        return {
          tasks,
          nextPageToken: encodePageToken(after, 0),
          totalSize: filtered ? tasks.length : totalCount,
        };
      }
    }
  }

  /**
   * Close an unclaimed task as not planned. Refused while an agent holds it, it is in
   * review or blocked, or it already finished. GitHub has no compare-and-swap, so a
   * claim that lands between the check and the close is detected afterwards: the issue
   * is reopened and the cancel refused.
   */
  async cancelTask(number: number): Promise<PoolTask> {
    const taskId = String(number);
    const before = await this.requireTask(number);
    if (isTerminalPoolState(before.state)) {
      throw new PoolTaskNotCancelableError(taskId, `it is already ${before.state}.`);
    }
    const held = holdReason(before);
    if (held) throw new PoolTaskNotCancelableError(taskId, `${held}.`);

    const { owner, repo } = this.factory.getConfig();
    const octokit = this.factory.getOctokit();
    await octokit.rest.issues.update({
      owner,
      repo,
      issue_number: number,
      state: "closed",
      state_reason: "not_planned",
    });

    const after = await this.getTask(number);
    const raced = after ? holdReason(after) : undefined;
    if (raced) {
      await octokit.rest.issues.update({
        owner,
        repo,
        issue_number: number,
        state: "open",
        state_reason: "reopened",
      });
      throw new PoolTaskNotCancelableError(
        taskId,
        `${raced} (claimed while it was being canceled).`
      );
    }
    await octokit.rest.issues
      .createComment({
        owner,
        repo,
        issue_number: number,
        body: `## A2A Task Canceled\n\nThe delegating client canceled this task before any agent claimed it.\n\n**Canceled at:** ${new Date().toISOString()}`,
      })
      .catch((error: unknown) =>
        this.logger.warn(`Could not record the cancellation on issue #${number}`, error)
      );
    return after ?? { ...before, state: "canceled", statusMessage: "Closed as not planned." };
  }

  /** A follow-up message from the client (e.g. an answer to `input_required`), recorded on the issue. */
  async addMessage(
    number: number,
    text: string,
    from: { submitter?: string; expectedContextId?: string } = {}
  ): Promise<PoolTask> {
    const task = await this.requireTask(number);
    if (from.expectedContextId && from.expectedContextId !== task.contextId) {
      throw new PoolContextMismatchError(String(number), from.expectedContextId);
    }
    if (isTerminalPoolState(task.state))
      throw new PoolTaskTerminalError(String(number), task.state);
    const { owner, repo } = this.factory.getConfig();
    await this.factory.getOctokit().rest.issues.createComment({
      owner,
      repo,
      issue_number: number,
      body: `## A2A Message\n\n${from.submitter ? `**From:** ${from.submitter}\n\n` : ""}${text}`,
    });
    return task;
  }

  private async requireTask(number: number): Promise<PoolTask> {
    const task = await this.getTask(number);
    if (!task) throw new PoolTaskNotFoundError(String(number));
    return task;
  }
}
