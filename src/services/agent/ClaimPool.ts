import {
  AGENT_FIELDS,
  type Agent,
  type CheckoutStrategy,
  type TaskRefusalCode,
} from "../../domain/agent-orchestration-types";
import { selfReviewRefusal } from "../../domain/claim-state-machine";
import { type StalePolicy, staleMinutesFor } from "../../domain/policy";
import {
  BOARD_PAGE_VALUE_FRAGMENTS,
  type BoardItemFieldsNode,
  boardItemFieldsSelection,
  readBoardClaimFields,
  readNamedField,
} from "../../infrastructure/github/board-item-fields";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import { anyLabelFilter } from "../../infrastructure/github/project-filter";
import { scanPages } from "../../infrastructure/github/util/paginate";
import type { AIServiceFactory } from "../ai/AIServiceFactory";
import { trackedGenerateText } from "../ai/context/response-meta";
import { InputSanitizer } from "../utils/InputSanitizer";
import { isExternalWorker } from "./AgentStaleness";
import { isWorkContainer } from "./ClaimableWork";
import { ageMs, reasonOf } from "./ClaimContext";
import { labelPriorityScore } from "./priority";
import { declaredBlockerNumbers, hasOpenBlocker as issueHasOpenBlocker } from "./TaskBlockers";
import { parseTaskId } from "./task-id";

/** Whether `issue` is in the milestone the caller asked for (always true when none was asked). */
export function matchesMilestone(issue: IssueWithProject, milestone: string | undefined): boolean {
  return !milestone || issue.milestone?.title.toLowerCase() === milestone.toLowerCase();
}

export interface ProjectItemFieldValue {
  field?: { name: string };
  text?: string;
  name?: string; // single-select value
}

/** The item's `agent_started_at`: when its work first began, if it was ever claimed. */
export function startedAtOf(item: ProjectItemNode): string | undefined {
  return item.fieldValues.nodes.find((fv) => fv.field?.name === AGENT_FIELDS.STARTED_AT)?.text;
}

export interface ProjectItemNode {
  id: string;
  project: { id: string };
  fieldValues: {
    nodes: ProjectItemFieldValue[];
  };
}

export interface IssueWithProject {
  id: string;
  number: number;
  title: string;
  body: string;
  state: string;
  createdAt: string;
  labels: { nodes: Array<{ name: string }> };
  milestone: { title: string; dueOn?: string | null } | null;
  /** Native "blocked by" edges (absent when the schema does not know the field). */
  blockedBy?: { nodes: Array<{ number: number; state?: string }> };
  projectItems: {
    nodes: ProjectItemNode[];
  };
  /** Set for a pool read from a project: the issue is tracked on more than one board. */
  onOtherBoards?: boolean;
  /** An epic/PRD (by type or label) or an issue with open sub-issues: it groups work and is never claimed. */
  container?: boolean;
}

/**
 * The order a named project view sorts its pool by.
 *
 * A view is GitHub's own pool definition: it carries the filter it selects
 * with and the order it sorts by. The order is what the claim path can
 * honour, so the first task in the view's order is the one handed out.
 */
export interface ViewOrder {
  /** The view's name — used in the rationale. */
  view: string;
  /** The field the view sorts by. */
  field: string;
  /** The direction the view sorts in. */
  direction: "ASC" | "DESC";
}

/** A claimable task with the scores the strategies order it by. */
interface Candidate {
  issue: IssueWithProject;
  priorityScore: number;
  skillScore: number;
  createdAt: number;
  dueOn: number | null;
}

/**
 * The claiming pool read from ONE project: its items (cursor-paginated), only the issue fields a
 * claim needs, and the item's claim fields (read by name, so no page of field values can drop
 * `agent_claimed_by`; see `board-item-fields.ts`). Native edges (`blockedBy`, `issueType`,
 * `subIssuesSummary`) are required: github.com only.
 *
 * Connection sizes are kept small on purpose (GraphQL cost is the number of requested nodes /
 * 100). `projectItems(first: 1) { totalCount }` only tells whether an issue sits on other
 * boards; the claim on those is checked lazily for the one candidate that is chosen.
 *
 * `$filter` is GitHub's project filter (`items(query:)`, see `project-filter.ts`): left out, the
 * pages are the board's own and whole.
 */
const PROJECT_POOL_QUERY = `
  query($projectId: ID!, $cursor: String, $filter: String) {
    node(id: $projectId) {
      ... on ProjectV2 {
        items(first: 50, after: $cursor, query: $filter) {
          nodes {
            id
            isArchived
            content {
              ... on Issue {
                id
                number
                title
                body
                state
                createdAt
                repository { nameWithOwner }
                labels(first: 10) { nodes { name } }
                milestone { title dueOn }
                blockedBy(first: 10) { nodes { number state } }
                issueType { name }
                subIssuesSummary { total completed }
                projectItems(first: 1) { totalCount }
              }
            }
            ${boardItemFieldsSelection(BOARD_PAGE_VALUE_FRAGMENTS, [AGENT_FIELDS.STARTED_AT])}
          }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
`;

interface ProjectPoolItem {
  id: string;
  isArchived?: boolean;
  content: {
    id?: string;
    number?: number;
    title?: string;
    body?: string;
    state?: string;
    createdAt?: string;
    repository?: { nameWithOwner: string };
    labels?: { nodes: Array<{ name: string }> };
    milestone?: { title: string; dueOn?: string | null } | null;
    blockedBy?: { nodes: Array<{ number: number; state?: string }> };
    issueType?: { name: string } | null;
    subIssuesSummary?: { total: number; completed: number } | null;
    projectItems?: { totalCount: number };
  } | null;
  fieldValues: { nodes: ProjectItemFieldValue[] };
  /** The claim fields read by name (see `board-item-fields.ts`). */
  [alias: string]: unknown;
}

interface PoolPageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

interface ProjectPoolResponse {
  node: { items?: { nodes: ProjectPoolItem[]; pageInfo?: PoolPageInfo } } | null;
}

/** An open issue of this repository on the project, in the shape the claim path reads; others are not claimable here. */
function toPoolIssue(
  item: ProjectPoolItem,
  projectId: string,
  owner: string,
  repo: string
): IssueWithProject | undefined {
  const content = item.content;
  if (item.isArchived || !content?.number || content.state !== "OPEN") return undefined;
  if (content.repository?.nameWithOwner.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
    return undefined;
  }
  // The claim fields come by name, so a page of field values that overflowed never hides a claim.
  const claim = readBoardClaimFields(item as unknown as BoardItemFieldsNode);
  const fieldNodes = [...item.fieldValues.nodes];
  if (
    claim.claimedBy &&
    !fieldNodes.some((n) => n.field?.name === AGENT_FIELDS.CLAIMED_BY && n.text)
  ) {
    fieldNodes.push({ field: { name: AGENT_FIELDS.CLAIMED_BY }, text: claim.claimedBy });
  }
  if (claim.status && !fieldNodes.some((n) => n.field?.name === AGENT_FIELDS.STATUS && n.name)) {
    fieldNodes.push({ field: { name: AGENT_FIELDS.STATUS }, name: claim.status });
  }
  // The first-start stamp is written once: a page that dropped it would have a claim overwrite it.
  const startedAt = readNamedField(
    item as unknown as BoardItemFieldsNode,
    AGENT_FIELDS.STARTED_AT
  )?.text;
  if (startedAt && !fieldNodes.some((n) => n.field?.name === AGENT_FIELDS.STARTED_AT && n.text)) {
    fieldNodes.push({ field: { name: AGENT_FIELDS.STARTED_AT }, text: startedAt });
  }
  return {
    id: content.id ?? "",
    number: content.number,
    title: content.title ?? "",
    body: content.body ?? "",
    state: content.state,
    createdAt: content.createdAt ?? "",
    labels: content.labels ?? { nodes: [] },
    milestone: content.milestone ?? null,
    ...(content.blockedBy ? { blockedBy: content.blockedBy } : {}),
    onOtherBoards: (content.projectItems?.totalCount ?? 1) > 1,
    container: isWorkContainer({
      labels: (content.labels?.nodes ?? []).map((l) => l.name),
      issueType: content.issueType?.name,
      openSubIssues: content.subIssuesSummary
        ? content.subIssuesSummary.total - content.subIssuesSummary.completed
        : 0,
    }),
    projectItems: {
      nodes: [{ id: item.id, project: { id: projectId }, fieldValues: { nodes: fieldNodes } }],
    },
  };
}

/** Blocked tasks are skipped unless the caller opts out with `skipBlocked: false`. */
function skipsBlocked(options?: CheckoutOptions): boolean {
  return options?.skipBlocked !== false;
}

/** Max pages of project items to scan for checkout (50 items, 2 rate-limit points each as `rateLimit.cost` reports). */
const MAX_PROJECT_POOL_PAGES = 20;

/**
 * Stop paging once this many claimable tasks were found. Ranking then applies
 * within them (project board order / repo creation order), not the whole backlog.
 */
const CANDIDATE_TARGET = 50;

/**
 * The cursors the last scan of a board followed, by the options that decide how deep a scan goes.
 * The next scan of the same board asks for those pages together instead of one after the other
 * (`scanPages` checks every cursor against the page before it), so a claim's pool read costs one
 * page of waiting however big the board is. Process-wide like the board's field ids: a claim builds
 * a fresh factory per call.
 */
const poolPageGuesses = new Map<string, string[]>();
const MAX_POOL_PAGE_GUESSES = 64;

/** Forget every remembered scan (tests; a process never needs to). */
export function clearPoolPageGuesses(): void {
  poolPageGuesses.clear();
}

/**
 * The options that decide how deep a scan of the board goes (not what it returns). A filtered scan
 * pages a different connection than a whole one, so its cursors are remembered apart.
 */
function poolScanKey(
  options: CheckoutOptions,
  viewOrder: ViewOrder | undefined,
  filtered: boolean
): string {
  return JSON.stringify([
    options.projectId,
    viewOrder !== undefined,
    options.reviewQueue === true,
    options.labels ?? [],
    options.milestone ?? null,
    skipsBlocked(options),
    filtered,
  ]);
}

function rememberPoolPages(key: string, cursors: string[]): void {
  poolPageGuesses.delete(key);
  poolPageGuesses.set(key, cursors);
  if (poolPageGuesses.size > MAX_POOL_PAGE_GUESSES) {
    const oldest = poolPageGuesses.keys().next().value;
    if (oldest !== undefined) poolPageGuesses.delete(oldest);
  }
}

/** Bound on re-picks after a candidate proved to be claimed on another board. */
export const MAX_OTHER_BOARD_CHECKS = 5;

/** What a caller of `checkoutTask` sends: `projectId` may be omitted, the server's `PROJECT_ID` then applies. */
export type CheckoutRequest = Omit<CheckoutOptions, "projectId"> & { projectId?: string };

export interface CheckoutOptions {
  strategy?: CheckoutStrategy;
  labels?: string[];
  /** The project whose open items are the claiming pool (the server fills in `PROJECT_ID` when the caller omits it). */
  projectId: string;
  /**
   * The named project view that defines the claiming pool.
   *
   * A view is GitHub's own pool definition: it carries the filter the view
   * selects with and the order the view sorts by. The order is what the
   * claim path can honour — the first task in the view's order is the one
   * that is handed out. The view's filter expression is GitHub-internal and
   * stays where it belongs: `manage_project/list_views` returns it, so a
   * caller can see exactly which tasks the view selects.
   */
  view?: string;
  /** Skip issues whose declared blockers are still open. */
  skipBlocked?: boolean;
  /** Only consider issues in this milestone (matched by title, case-insensitive). */
  milestone?: string;
  /**
   * If true, only consider issues currently in the `review` state
   * (for reviewer agents). Mutually exclusive with other strategies.
   */
  reviewQueue?: boolean;
  /**
   * PM assignment: if set, checkout this specific issue instead of
   * running candidate selection. The agent claims this issue directly.
   */
  issueNumber?: number;
}

/**
 * Core service for atomic task checkout, release, completion, and heartbeat
 * management. Works with GitHub Project V2 custom fields to track which agent
 * has claimed each issue.

/** Why a direct assignment or pick was refused. */
export interface PoolRefusal {
  code: TaskRefusalCode;
  message: string;
}

/** One read of the claiming pool: the issues, and whether they are only what a label filter selected. */
export interface PoolRead {
  issues: IssueWithProject[];
  /** The issues are the filtered read's: a task GitHub's index has not caught up with may be missing (see {@link ClaimPool.fetchPool}). */
  narrowed: boolean;
}

/**
 * The claiming pool: what one project offers, which task a strategy picks from it and why a
 * direct assignment is refused. Read-only: it never writes to the board or the registry.
 */
export class ClaimPool {
  constructor(
    private readonly factory: GitHubRepositoryFactory,
    private readonly aiFactory: AIServiceFactory
  ) {}

  /**
   * Resolve the named view, then read the claiming pool. A view that cannot be
   * used is reported as `error` before any pool query is paid for.
   *
   * `widen` is there when `issues` came from a label-filtered read: it reads the whole board, for
   * a caller whose offer ran dry (every task the filtered read held is held back, or none is
   * left) before it answers that no task is free.
   */
  async readClaimPool(
    owner: string,
    repo: string,
    options: CheckoutOptions
  ): Promise<{
    issues: IssueWithProject[];
    viewOrder?: ViewOrder;
    error?: string;
    widen?: () => Promise<IssueWithProject[]>;
  }> {
    let viewOrder: ViewOrder | undefined;
    if (!options.issueNumber) {
      const view = await this.resolveViewOrder(options);
      if (view.error) return { issues: [], error: view.error };
      viewOrder = view.order;
    }
    const read = await this.fetchPool(owner, repo, options, viewOrder);
    return {
      issues: read.issues,
      viewOrder,
      ...(read.narrowed
        ? { widen: () => this.scanBoard(owner, repo, options, viewOrder, undefined) }
        : {}),
    };
  }

  /**
   * The order of the named view the caller claims from.
   *
   * No view named: nothing to resolve. A view the caller named but that cannot
   * be used (no projectId, not found, unreadable) is an `error` — silently
   * claiming from the wrong pool is worse than refusing. A view with no sort
   * leaves the claim to the strategy.
   */
  async resolveViewOrder(options: CheckoutOptions): Promise<{ order?: ViewOrder; error?: string }> {
    const view = options.view;
    if (!view) return {};

    try {
      const views = await this.factory
        .createProjectRepository()
        .listViews(options.projectId, { name: view });
      if (views.length === 0) {
        return {
          error: `View "${view}" not found in project ${options.projectId}. List the project's views with manage_project list_views.`,
        };
      }
      const sort = views[0]?.sortBy?.[0];
      if (!sort?.field) return {};
      return { order: { view, field: sort.field, direction: sort.direction ?? "ASC" } };
    } catch (error) {
      return { error: `View "${view}" could not be read: ${reasonOf(error)}` };
    }
  }

  /**
   * The pool a claim chooses from: the open items of ONE project
   * (cursor-paginated, issue fields trimmed to what a claim reads). Paging
   * stops as soon as the pool can answer the request: the requested issue was
   * found, or `CANDIDATE_TARGET` claimable tasks were seen. A named view sorts
   * by a field that board order does not reflect, so it reads the whole
   * bounded pool. A board scanned before is paged in parallel (`scanPages`);
   * the result is the one a sequential scan returns.
   *
   * A request with `labels` first reads only the items GitHub's project filter selects for them
   * (`anyLabelFilter`: ANY of the labels, as `pickCandidate` judges them): a small page where a
   * scan of a big board is many, and the quicker request. The selection comes from GitHub's
   * search index, which is EVENTUALLY CONSISTENT (it trails a board change by a second or two),
   * while every row it returns carries live data. So the filter only decides which rows are read;
   * each row is judged as ever (exact label, state, claim fields, blockers). A stale positive (a
   * label removed, an issue closed a moment ago) is dropped there; a task the index has not yet
   * caught up with (freshly labelled or added) is found by reading the whole board whenever the
   * filtered read holds nothing to offer ({@link ClaimPool.narrowedReadAnswers}), or the offer
   * runs dry later (`readClaimPool`'s `widen`): a task that just appeared is never reported as
   * "no task". A request the filter cannot take (no labels, a label with a quote, a direct
   * assignment, the review queue, which ignores labels) reads the whole board.
   */
  async fetchPool(
    owner: string,
    repo: string,
    options: CheckoutOptions,
    viewOrder?: ViewOrder
  ): Promise<PoolRead> {
    const filter =
      options.issueNumber || options.reviewQueue ? undefined : anyLabelFilter(options.labels);
    if (filter !== undefined) {
      const issues = await this.scanBoard(owner, repo, options, viewOrder, filter);
      if (this.narrowedReadAnswers(issues, options)) return { issues, narrowed: true };
    }
    const issues = await this.scanBoard(owner, repo, options, viewOrder, undefined);
    return { issues, narrowed: false };
  }

  /**
   * Whether a label-filtered read can stand for the whole board. It must hold a task the caller
   * may claim, and every such task must be judgeable on what the read holds: a body that names a
   * blocker the read does not hold ("Depends on #12") cannot be judged, since #12 may be open on
   * the board without the label, and only a whole read says so. (Native `blockedBy` edges carry
   * their state and need nothing else.)
   */
  private narrowedReadAnswers(issues: IssueWithProject[], options: CheckoutOptions): boolean {
    const open = new Set(issues.map((i) => i.number));
    let claimable = false;
    for (const issue of issues) {
      if (!this.isPoolCandidate(issue, options, open)) continue;
      if (declaredBlockerNumbers(issue.body).some((number) => !open.has(number))) return false;
      claimable = true;
    }
    return claimable;
  }

  /** One scan of the board's items, selected by the project filter when there is one. */
  private async scanBoard(
    owner: string,
    repo: string,
    options: CheckoutOptions,
    viewOrder: ViewOrder | undefined,
    filter: string | undefined
  ): Promise<IssueWithProject[]> {
    const { projectId } = options;
    const all: IssueWithProject[] = [];
    let claimable = 0;
    // A direct assignment stops wherever its issue sits; only a scan the board's size decides repeats.
    const key = options.issueNumber
      ? undefined
      : poolScanKey(options, viewOrder, filter !== undefined);

    const followed = await scanPages<ProjectPoolResponse>(
      {
        maxPages: MAX_PROJECT_POOL_PAGES,
        fetchPage: (cursor) =>
          this.factory.graphql<ProjectPoolResponse>(PROJECT_POOL_QUERY, {
            projectId,
            cursor,
            filter,
          }),
        take: (resp) => {
          const items = resp.node?.items;
          if (!items) throw new Error(`Project ${projectId} not found or not accessible`);
          const nodes = items.nodes.flatMap(
            (item) => toPoolIssue(item, projectId, owner, repo) ?? []
          );
          all.push(...nodes);
          if (options.issueNumber) return nodes.some((n) => n.number === options.issueNumber);
          if (viewOrder) return false;
          const open = new Set(all.map((i) => i.number));
          claimable += nodes.filter((i) => this.isPoolCandidate(i, options, open)).length;
          return claimable >= CANDIDATE_TARGET;
        },
        cursorAfter: (resp) => {
          const pageInfo = resp.node?.items?.pageInfo;
          return pageInfo?.hasNextPage && pageInfo.endCursor ? pageInfo.endCursor : undefined;
        },
      },
      key ? (poolPageGuesses.get(key) ?? []) : []
    );
    if (key) rememberPoolPages(key, followed);

    return all;
  }

  /** Whether `issue` would survive the candidate filters; used only to decide when to stop paging. */
  isPoolCandidate(
    issue: IssueWithProject,
    options: CheckoutOptions | undefined,
    openNumbers: Set<number>
  ): boolean {
    const item = this.selectProjectItem(issue, options?.projectId);
    if (!item || !matchesMilestone(issue, options?.milestone)) return false;
    const fields = item.fieldValues.nodes;
    const status = fields.find((fv) => fv.field?.name === AGENT_FIELDS.STATUS)?.name;
    if (options?.reviewQueue) {
      return (
        status === "review" &&
        !fields.some((fv) => fv.field?.name === AGENT_FIELDS.CLAIMED_BY && fv.text)
      );
    }
    if (issue.container) return false;
    if (
      options?.labels?.length &&
      !options.labels.some((l) => issue.labels.nodes.some((n) => n.name === l))
    ) {
      return false;
    }
    if (fields.some((fv) => fv.field?.name === AGENT_FIELDS.CLAIMED_BY && fv.text)) return false;
    if (status && status !== "unclaimed") return false;
    return !skipsBlocked(options) || !hasOpenBlocker(issue, openNumbers);
  }

  /**
   * AI-assisted candidate selection. Ranks the claimable pool with the
   * LLM (Vercel AI SDK `generateText` with `Output.object`) when a model is available, and
   * gracefully falls back to deterministic priority+skills ranking when
   * AI is unavailable or the call fails.
   */
  async pickCandidateWithAI(
    issues: IssueWithProject[],
    options?: CheckoutOptions,
    agent?: Agent,
    viewOrder?: ViewOrder
  ): Promise<{ issue: IssueWithProject; rationale?: string } | null> {
    const fallback = this.pickCandidate(issues, options, agent?.capabilities, viewOrder);
    if (!fallback) return null;

    try {
      const model = this.aiFactory.getBestAvailableModel();
      if (!model) return fallback;

      // Build the candidate pool (same eligibility rules as pickCandidate)
      const openNumbers = new Set(issues.map((i) => i.number));
      const pool: Array<{
        number: number;
        title: string;
        labels: string[];
        milestone: string | null;
        createdAt: string;
        skillScore: number;
        blocked: boolean;
      }> = [];

      for (const issue of issues) {
        const item = this.selectProjectItem(issue, options?.projectId);
        if (!item) continue;
        if (issue.container) continue;
        if (!matchesMilestone(issue, options?.milestone)) continue;
        const labels = issue.labels.nodes.map((l) => l.name);
        const claimedBy = item.fieldValues.nodes.find(
          (fv) => fv.field?.name === AGENT_FIELDS.CLAIMED_BY
        );
        const status = item.fieldValues.nodes.find((fv) => fv.field?.name === AGENT_FIELDS.STATUS);
        if (claimedBy?.text) continue;
        if (isClaimedOnAnotherBoard(issue, item.id)) continue;
        if (status?.name && status.name !== "unclaimed") continue;
        if (skipsBlocked(options) && hasOpenBlocker(issue, openNumbers)) continue;
        if (options?.labels?.length) {
          const issueLabels = new Set(labels.map((l) => l.toLowerCase()));
          if (!options.labels.some((l) => issueLabels.has(l.toLowerCase()))) continue;
        }

        let skillScore = 0;
        if (agent?.capabilities?.length) {
          const issueLabels = new Set(labels.map((l) => l.toLowerCase()));
          for (const cap of agent.capabilities) {
            if (issueLabels.has(cap.toLowerCase())) skillScore++;
          }
        }

        pool.push({
          number: issue.number,
          title: issue.title,
          labels,
          milestone: issue.milestone?.title ?? null,
          createdAt: issue.createdAt,
          skillScore,
          blocked: hasOpenBlocker(issue, openNumbers),
        });
      }

      if (pool.length === 0) return fallback;

      const { Output } = await import("ai");
      const { z } = await import("zod");

      const schema = z.object({
        issueNumber: z.number().int().positive(),
        rationale: z.string().describe("One or two sentences explaining the selection"),
      });

      const { output: object } = await trackedGenerateText({
        model,
        output: Output.object({ schema }),
        instructions:
          "You are a task dispatcher for an autonomous agent swarm. " +
          "Pick the single most appropriate task for the given agent from the candidate list. " +
          "Prefer tasks matching the agent's skills, highest priority, unblocked, and closest deadlines. " +
          "Respond with the issue number you chose and a short rationale.",
        prompt:
          `Agent: ${agent?.name ?? "unknown"} (role: ${agent?.role ?? "general"})\n` +
          `Agent capabilities: ${agent?.capabilities?.join(", ") || "none"}\n\n` +
          `Candidate issues:\n${pool
            .map(
              (c) =>
                `- #${c.number} "${InputSanitizer.sanitizeText(c.title)}" [labels: ${c.labels.join(", ") || "none"}] [milestone: ${c.milestone ?? "none"}] [skillScore: ${c.skillScore}] [blocked: ${c.blocked}] [created: ${c.createdAt.slice(0, 10)}]`
            )
            .join("\n")}`,
      });

      const chosen = pool.find((c) => c.number === object.issueNumber) ?? pool[0];
      const issue = issues.find((i) => i.number === chosen.number);
      if (!issue) return fallback;

      return { issue, rationale: object.rationale };
    } catch {
      // AI failure is non-fatal — fall back to deterministic ranking
      return fallback;
    }
  }

  /**
   * Pick the best unclaimed candidate using the requested strategy.
   * Each strategy returns an ordered ranking; `highest_priority` is the
   * default and factors in both priority labels and skill match.
   */
  pickCandidate(
    issues: IssueWithProject[],
    options?: CheckoutOptions,
    agentCapabilities?: string[],
    viewOrder?: ViewOrder
  ): { issue: IssueWithProject; rationale?: string } | null {
    const strategy = options?.reviewQueue
      ? "review_queue"
      : (options?.strategy ?? "highest_priority");

    // For reviewer agents: only consider issues in the `review` state.
    if (strategy === "review_queue") {
      return this.pickFromState(issues, "review", options, "Needs review");
    }

    // Build the pool of claimable candidates with scoring context.
    const openNumbers = new Set(issues.map((i) => i.number));
    const candidates: Candidate[] = [];

    for (const issue of issues) {
      // Skip issues without a claimable project item for the requested project.
      const item = this.selectProjectItem(issue, options?.projectId);
      if (!item) continue;
      if (issue.container) continue; // an epic/PRD groups work; its sub-issues are the tasks
      if (!matchesMilestone(issue, options?.milestone)) continue;

      // Filter by labels if requested
      if (options?.labels?.length) {
        const issueLabels = new Set(issue.labels.nodes.map((l) => l.name));
        if (!options.labels.some((l) => issueLabels.has(l))) continue;
      }

      // Check agent fields on the selected project item — must be unclaimed
      const fieldValues = item.fieldValues.nodes;

      const claimedBy = fieldValues.find((fv) => fv.field?.name === AGENT_FIELDS.CLAIMED_BY);
      if (claimedBy?.text) continue; // already claimed
      if (isClaimedOnAnotherBoard(issue, item.id)) continue; // claimed on another board

      const status = fieldValues.find((fv) => fv.field?.name === AGENT_FIELDS.STATUS);
      // Accept if status is absent, 'unclaimed', or empty
      if (status?.name && status.name !== "unclaimed") continue;

      // Dependency awareness: skip issues whose declared blockers are open
      if (skipsBlocked(options) && hasOpenBlocker(issue, openNumbers)) {
        continue;
      }

      // Priority score from labels (P0/P1/P2/P3 or priority:critical/high/medium/low)
      const labels = issue.labels.nodes.map((l) => l.name);
      const priorityScore = labelPriorityScore(labels);

      // Skill match score
      let skillScore = 0;
      if (agentCapabilities?.length) {
        const issueLabels = new Set(labels.map((l) => l.toLowerCase()));
        for (const cap of agentCapabilities) {
          if (issueLabels.has(cap.toLowerCase())) skillScore++;
        }
      }

      candidates.push({
        issue,
        priorityScore,
        skillScore,
        createdAt: new Date(issue.createdAt).getTime(),
        dueOn: issue.milestone?.dueOn ? new Date(issue.milestone.dueOn).getTime() : null,
      });
    }

    if (candidates.length === 0) return null;

    // A named view IS the pool: its order decides which task is handed out
    // first. The strategy still decides which tasks qualify at all.
    if (viewOrder) {
      this.sortByViewOrder(candidates, options, viewOrder);
      return {
        issue: candidates[0].issue,
        rationale: `First in the "${viewOrder.view}" view order (${viewOrder.field} ${viewOrder.direction})`,
      };
    }

    switch (strategy) {
      case "oldest_first": {
        candidates.sort((a, b) => a.createdAt - b.createdAt);
        return {
          issue: candidates[0].issue,
          rationale: "Oldest task first",
        };
      }

      case "milestone_deadline": {
        // Issues with a milestone deadline first (soonest deadline), then no deadline
        candidates.sort((a, b) => {
          if (a.dueOn == null && b.dueOn == null) return b.priorityScore - a.priorityScore;
          if (a.dueOn == null) return 1;
          if (b.dueOn == null) return -1;
          return a.dueOn - b.dueOn;
        });
        const best = candidates[0];
        return {
          issue: best.issue,
          rationale:
            best.dueOn != null
              ? `Earliest milestone deadline (${new Date(best.dueOn).toISOString().slice(0, 10)})`
              : "No milestone deadline — highest priority fallback",
        };
      }

      case "skills_match": {
        candidates.sort((a, b) => b.skillScore - a.skillScore || b.priorityScore - a.priorityScore);
        const best = candidates[0];
        return {
          issue: best.issue,
          rationale: `Best skill match (${best.skillScore} matching capability/label pairs)`,
        };
      }

      case "ai": {
        // AI ranking happens in the caller (checkoutTask) because it needs
        // async model access; here we return the highest-scoring fallback.
        candidates.sort(
          (a, b) => b.priorityScore + b.skillScore - (a.priorityScore + a.skillScore)
        );
        return {
          issue: candidates[0].issue,
          rationale: "AI ranking unavailable — fell back to priority + skills",
        };
      }

      default: {
        candidates.sort((a, b) => b.priorityScore - a.priorityScore || b.skillScore - a.skillScore);
        const best = candidates[0];
        return {
          issue: best.issue,
          rationale:
            best.priorityScore > 0
              ? `Highest priority (priority score ${best.priorityScore})`
              : "Highest priority — no priority labels, best skill match",
        };
      }
    }
  }

  /**
   * Order the candidates the way the named view orders its pool.
   *
   * The view's sort field is read from the item's field values; an item
   * that does not carry the field sorts last, so a task that cannot be
   * compared never wins the claim by accident.
   */
  sortByViewOrder(
    candidates: Candidate[],
    options: CheckoutOptions | undefined,
    viewOrder: ViewOrder
  ): void {
    const fieldValue = (issue: IssueWithProject): string | null => {
      const item = this.selectProjectItem(issue, options?.projectId);
      if (!item) return null;
      for (const fv of item.fieldValues.nodes) {
        if (fv.field?.name !== viewOrder.field) continue;
        return fv.text ?? fv.name ?? null;
      }
      return null;
    };

    candidates.sort((a, b) => {
      const left = fieldValue(a.issue);
      const right = fieldValue(b.issue);
      if (left === null && right === null) return 0;
      if (left === null) return 1;
      if (right === null) return -1;
      const comparison = left.localeCompare(right, undefined, { numeric: true });
      return viewOrder.direction === "DESC" ? -comparison : comparison;
    });
  }

  /**
   * Pick from the issues in a specific agent_status state (e.g. the review
   * queue): the oldest issue that nobody holds. An item already claimed (by an
   * author still holding it, or another reviewer) is skipped, so it never
   * blocks the items behind it.
   */
  pickFromState(
    issues: IssueWithProject[],
    state: string,
    options?: CheckoutOptions,
    label = "Issue in queue"
  ): { issue: IssueWithProject; rationale?: string } | null {
    let oldest: IssueWithProject | undefined;
    for (const issue of issues) {
      const item = this.selectProjectItem(issue, options?.projectId);
      if (!item) continue;
      if (!matchesMilestone(issue, options?.milestone)) continue;

      const fields = item.fieldValues.nodes;
      if (fields.find((fv) => fv.field?.name === AGENT_FIELDS.STATUS)?.name !== state) continue;
      if (fields.some((fv) => fv.field?.name === AGENT_FIELDS.CLAIMED_BY && fv.text)) continue;
      if (item.id && isClaimedOnAnotherBoard(issue, item.id)) continue;

      if (
        !oldest ||
        issue.createdAt < oldest.createdAt ||
        (issue.createdAt === oldest.createdAt && issue.number < oldest.number)
      ) {
        oldest = issue;
      }
    }
    return oldest ? { issue: oldest, rationale: label } : null;
  }

  selectProjectItem(issue: IssueWithProject, projectId?: string): ProjectItemNode | undefined {
    if (projectId) {
      return issue.projectItems.nodes.find((item) => item.project.id === projectId);
    }
    return issue.projectItems.nodes[0];
  }

  /**
   * Why a PM assignment of `issue` (checkout with an explicit issue number)
   * must be refused: the same eligibility the pool applies. The task has to be
   * free on the board (status `unclaimed`, or `review` for a reviewer) and,
   * unless the caller passes `skipBlocked: false`, have no open blocker.
   */
  directAssignmentRefusal(
    issue: IssueWithProject,
    item: ProjectItemNode | undefined,
    options: CheckoutOptions,
    openNumbers: Set<number>
  ): { code: TaskRefusalCode; message: string } | undefined {
    const status = item?.fieldValues.nodes.find(
      (fv) => fv.field?.name === AGENT_FIELDS.STATUS
    )?.name;
    if (options.reviewQueue) {
      return status === "review"
        ? undefined
        : {
            code: "NOT_IN_REVIEW",
            message: `Task #${issue.number} is in the project but is not awaiting review (board status: ${status ?? "none"}): only a submitted task can be claimed from the review queue`,
          };
    }
    if (issue.container) {
      return {
        code: "TASK_NOT_CLAIMABLE",
        message: `Task #${issue.number} is an epic/PRD or has open sub-issues: claim one of its sub-issues instead`,
      };
    }
    if (status && status !== "unclaimed") {
      return {
        code: "TASK_NOT_CLAIMABLE",
        message: `Task #${issue.number} is ${status} on the board and cannot be assigned`,
      };
    }
    if (skipsBlocked(options) && hasOpenBlocker(issue, openNumbers)) {
      return {
        code: "TASK_BLOCKED",
        message: `Task #${issue.number} has open blockers; finish them first, or pass skipBlocked: false to assign it anyway`,
      };
    }
    return undefined;
  }
}

/**
 * The issues in review whose verdict `reviewerId` may not give: it submitted them, or is an
 * ancestor or descendant of the submitter (`selfReviewRefusal`). The review queue skips them so
 * the oldest such item does not stand in front of every reviewable one.
 */
export function tasksBarredFromReview(agents: readonly Agent[], reviewerId: string): Set<number> {
  const submittersByTask = new Map<string, string[]>();
  for (const agent of agents) {
    if (agent.status !== "needs_review" || agent.currentTaskId === undefined) continue;
    submittersByTask.set(agent.currentTaskId, [
      ...(submittersByTask.get(agent.currentTaskId) ?? []),
      agent.id,
    ]);
  }
  const barred = new Set<number>();
  for (const [taskId, submitterIds] of submittersByTask) {
    if (!selfReviewRefusal(reviewerId, submitterIds, agents, taskId)) continue;
    const issueNumber = parseTaskId(taskId);
    if (issueNumber !== undefined) barred.add(issueNumber);
  }
  return barred;
}

/**
 * The issues held for the rework of another agent (an unexpired rejection hold). A hold whose
 * owner has been silent past its role's stale limit is released: a crashed submitter must not
 * strand the rework (single-owner claims: the task is unclaimed, only the hold keeps it back).
 */
export function tasksReservedForOthers(
  agents: readonly Agent[],
  agentId: string,
  stale: StalePolicy
): Set<number> {
  const now = Date.now();
  const held = new Set<number>();
  for (const other of agents) {
    const reservation = other.reworkReservation;
    if (other.id === agentId || !reservation) continue;
    if (new Date(reservation.until).getTime() <= now) continue;
    if (
      !isExternalWorker(other) &&
      other.lastHeartbeat !== undefined &&
      ageMs(other.lastHeartbeat, now) >= staleMinutesFor(stale, other.role) * 60_000
    ) {
      continue;
    }
    const issueNumber = parseTaskId(reservation.taskId);
    if (issueNumber !== undefined) held.add(issueNumber);
  }
  return held;
}

/** Whether `issue` declares blockers that are still open (see {@link issueHasOpenBlocker}). */
function hasOpenBlocker(issue: IssueWithProject, openNumbers: Set<number>): boolean {
  return issueHasOpenBlocker(
    { body: issue.body, labels: issue.labels.nodes.map((l) => l.name), blockedBy: issue.blockedBy },
    openNumbers
  );
}

/**
 * Is the task already claimed on another board?
 *
 * An issue can be tracked on several projects. The claim is written on ONE
 * project item, so without this guard a second board would still see the
 * task as free and a second agent would pick up the very same work. The
 * issue's other project items come with the pool, so the check costs
 * nothing extra.
 */
function isClaimedOnAnotherBoard(issue: IssueWithProject, selectedItemId: string): boolean {
  return issue.projectItems.nodes.some(
    (item) =>
      item.id !== selectedItemId &&
      item.fieldValues.nodes.some(
        (fv) => fv.field?.name === AGENT_FIELDS.CLAIMED_BY && Boolean(fv.text)
      )
  );
}
