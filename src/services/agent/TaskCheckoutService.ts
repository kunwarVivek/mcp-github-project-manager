import type {
  Agent,
  AgentHeartbeat,
  AgentTaskContext,
  CheckoutStrategy,
  TaskCheckoutResult,
  TaskRefusalCode,
} from "../../domain/agent-orchestration-types";
import {
  AGENT_FIELDS,
  AGENT_REGISTRY_BRANCH,
  DEFAULT_HEARTBEAT_TIMEOUT_MINUTES,
} from "../../domain/agent-orchestration-types";
import {
  AgentHeartbeatEvent,
  TaskApprovedEvent,
  TaskCheckedOutEvent,
  TaskCompletedEvent,
  TaskReclaimedEvent,
  TaskRejectedEvent,
  TaskReleasedEvent,
  TaskSubmittedForReviewEvent,
} from "../../domain/events";
import { domainEventBus } from "../../domain/events/DomainEventBus";
import {
  defaultOpsPolicyDocument,
  type OpsPolicyProvider,
  staleMinutesFor,
} from "../../domain/policy";
import { countOf } from "../../domain/text";
import { AgentNotFoundError, type AgentStore } from "../../infrastructure/agent/AgentStore";
import type { IssueClaim } from "../../infrastructure/agent/IssueClaimStore";
import {
  ClaimNotHeldError,
  ItemHeartbeatStore,
  MissingAgentFieldError,
} from "../../infrastructure/agent/ItemHeartbeatStore";
import { ProjectFieldSetup } from "../../infrastructure/agent/ProjectFieldSetup";
import { WorkProductStore } from "../../infrastructure/agent/WorkProductStore";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import { isMissingNativeCapability } from "../../infrastructure/github/native-capability";
import { projectFieldUnionSelection } from "../../infrastructure/github/project-field-fragments";
import { type ILogger, Logger } from "../../infrastructure/logger";
import { AIServiceFactory } from "../ai/AIServiceFactory";
import { mapErrorToMCPError } from "../utils/ErrorMapper";
import { InputSanitizer } from "../utils/InputSanitizer";
import { AgentBudgetService } from "./AgentBudgetService";
import type { AgentContextService } from "./AgentContextService";
import { AgentFieldProvisioner, AgentFieldProvisioningError } from "./AgentFieldProvisioner";
import { AgentHeartbeatResolver, claimantChain } from "./AgentHeartbeatResolver";
import { isExternalWorker } from "./AgentStaleness";
import { isWorkContainer } from "./ClaimableWork";
import { checkPrLinksIssue } from "./PrLinkage";
import { hasOpenBlocker as issueHasOpenBlocker } from "./TaskBlockers";
import { invalidTaskId, parseTaskId } from "./task-id";

/** Milliseconds since `iso`; `Infinity` when absent or unparsable (nothing proves it is recent). */
function ageMs(iso: string | undefined, now: number): number {
  const at = iso ? new Date(iso).getTime() : Number.NaN;
  return Number.isNaN(at) ? Number.POSITIVE_INFINITY : now - at;
}

/** An exhausted budget survives a release or completion: only a budget change clears it. */
function statusAfterRelease(agent: Agent): Agent["status"] {
  return agent.status === "budget_exhausted" ? "budget_exhausted" : "idle";
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether `issue` is in the milestone the caller asked for (always true when none was asked). */
function matchesMilestone(issue: IssueWithProject, milestone: string | undefined): boolean {
  return !milestone || issue.milestone?.title.toLowerCase() === milestone.toLowerCase();
}

/** How long a rejected task is held for its author before the pool offers it to anyone. */
const REWORK_RESERVATION_MINUTES = 30;

/** A stale claim: who holds it, for how long it has been silent, and what they last reported. */
export interface StaleTaskDetail {
  agentId: string;
  taskId: string;
  title?: string;
  heartbeatAgeMinutes: number;
  /** The silence limit this agent was judged against (its role's, unless a flat limit was asked for). */
  staleAfterMinutes: number;
  lastProgress?: number;
}

/** Outcome of a reclaim sweep. On a dry run `reclaimed` is 0 and `details` lists what would be reclaimed. */
export interface ReclaimResult {
  reclaimed: number;
  dryRun: boolean;
  details: StaleTaskDetail[];
  /**
   * Claims whose registry record was released but whose board claim could not be
   * cleared: they still count as reclaimed, and the board keeps a ghost claim until
   * the item is released or reclaimed again.
   */
  failures: Array<{ agentId: string; taskId: string; reason: string }>;
}

// ---------------------------------------------------------------------------
// GraphQL types
// ---------------------------------------------------------------------------

interface ProjectItemFieldValue {
  field?: { name: string };
  text?: string;
  name?: string; // single-select value
}

interface ProjectItemNode {
  id: string;
  project: { id: string };
  fieldValues: {
    nodes: ProjectItemFieldValue[];
  };
}

interface IssueWithProject {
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
interface ViewOrder {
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

interface FieldNode {
  id: string;
  name: string;
  dataType: string;
  options?: Array<{ id: string; name: string }>;
}

interface ListFieldsResponse {
  node: {
    fields: {
      nodes: FieldNode[];
    };
  };
}

// ---------------------------------------------------------------------------
// Queries & mutations
// ---------------------------------------------------------------------------

/**
 * The claiming pool read from ONE project: its items (cursor-paginated), only
 * the issue fields a claim needs, and the agent fields on the item itself.
 *
 * Connection sizes are kept small on purpose (GraphQL cost is the number of
 * requested nodes / 100): 50 items x (10 labels + 10 blockers + 20 field
 * values) + 50 board counts ≈ 21 points per page of 50 items, against ~103
 * per page of 100 for the repo-wide query that also loads every project item
 * of every issue. `projectItems(first: 1) { totalCount }` only tells whether an
 * issue sits on other boards; the claim on those is checked lazily for the one
 * candidate that is chosen.
 */
const PROJECT_POOL_QUERY = `
  query($projectId: ID!, $cursor: String) {
    node(id: $projectId) {
      ... on ProjectV2 {
        items(first: 50, after: $cursor) {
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
            fieldValues(first: 20) {
              nodes {
                ... on ProjectV2ItemFieldTextValue  { field { ... on ProjectV2Field { name } } text }
                ... on ProjectV2ItemFieldSingleSelectValue { field { ... on ProjectV2SingleSelectField { name } } name }
              }
            }
          }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
`;

/** Without the native edges a deployment may not know: label/body parsing and the `type:` label stand in. */
const PROJECT_POOL_QUERY_WITHOUT_NATIVE_EDGES = PROJECT_POOL_QUERY.replace(
  "                blockedBy(first: 10) { nodes { number state } }\n",
  ""
)
  .replace("                issueType { name }\n", "")
  .replace("                subIssuesSummary { total completed }\n", "");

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
      nodes: [{ id: item.id, project: { id: projectId }, fieldValues: item.fieldValues }],
    },
  };
}

/** Blocked tasks are skipped unless the caller opts out with `skipBlocked: false`. */
function skipsBlocked(options?: CheckoutOptions): boolean {
  return options?.skipBlocked !== false;
}

/** Max pages of project items to scan for checkout (50 items, ~21 points each). */
const MAX_PROJECT_POOL_PAGES = 20;

/**
 * Stop paging once this many claimable tasks were found. Ranking then applies
 * within them (project board order / repo creation order), not the whole backlog.
 */
const CANDIDATE_TARGET = 50;

/** The outcome of {@link TaskCheckoutService.releaseOrphanClaim}. */
export interface OrphanClaimRelease {
  success: boolean;
  dryRun: boolean;
  code?: TaskRefusalCode;
  message: string;
  /** What was freed (or, on a dry run, what would be). */
  released: Array<{
    layer: "registry" | "board";
    holder: string;
    projectId?: string;
    itemId?: string;
  }>;
  /** Writes that failed; the claim is only partly freed when this is not empty. */
  failures: Array<{ target: string; reason: string }>;
}

/** Bound on re-picks after a candidate proved to be claimed on another board. */
const MAX_OTHER_BOARD_CHECKS = 5;

const LIST_FIELDS_QUERY = `
  query($projectId: ID!) {
    node(id: $projectId) {
      ... on ProjectV2 {
        fields(first: 50) {
          nodes {
            ${projectFieldUnionSelection({ singleSelect: "options { id name }" })}
          }
        }
      }
    }
  }
`;

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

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
 */
export class TaskCheckoutService {
  private readonly factory: GitHubRepositoryFactory;
  private readonly agentStore: AgentStore;
  private readonly contextService: AgentContextService;
  private readonly aiFactory: AIServiceFactory;
  private readonly budgetService: AgentBudgetService;
  private readonly heartbeats: ItemHeartbeatStore;
  private readonly fieldProvisioner: AgentFieldProvisioner;
  private readonly heartbeatResolver: AgentHeartbeatResolver;
  private readonly workProducts: WorkProductStore;
  private readonly opsPolicy: OpsPolicyProvider;
  private readonly logger: ILogger;

  /**
   * @param factory - GitHub repository factory for API access.
   * @param agentStore - Agent registry for claim/release operations.
   * @param contextService - Service for building enriched task context.
   * @param aiFactory - AI service factory for AI-assisted checkout strategies.
   *     When omitted, defaults to the global singleton via `AIServiceFactory.getInstance()`.
   * @param budgetService - Budget gate for checkout. When omitted, one is built
   *     over the same agent store.
   * @param heartbeats - Hot heartbeat state on project items. When omitted, one
   *     is built over `factory`.
   * @param fieldProvisioner - Additively creates missing `agent_*` project
   *     fields on first use. When omitted, one is built over `factory`.
   * @param opsPolicy - The team policy: work-loop gates (review, linked PR) and
   *     the per-role stale limits. When omitted, the defaults apply.
   */
  constructor(
    factory: GitHubRepositoryFactory,
    agentStore: AgentStore,
    contextService: AgentContextService,
    aiFactory?: AIServiceFactory,
    budgetService?: AgentBudgetService,
    heartbeats?: ItemHeartbeatStore,
    fieldProvisioner?: AgentFieldProvisioner,
    opsPolicy?: OpsPolicyProvider
  ) {
    this.factory = factory;
    this.agentStore = agentStore;
    this.contextService = contextService;
    this.aiFactory = aiFactory ?? AIServiceFactory.getInstance();
    this.budgetService = budgetService ?? new AgentBudgetService(agentStore);
    this.heartbeats = heartbeats ?? new ItemHeartbeatStore(factory);
    this.fieldProvisioner =
      fieldProvisioner ?? new AgentFieldProvisioner(new ProjectFieldSetup(factory));
    this.heartbeatResolver = new AgentHeartbeatResolver(this.heartbeats);
    this.workProducts = new WorkProductStore(factory);
    this.opsPolicy = opsPolicy ?? { get: async () => defaultOpsPolicyDocument(new Date()) };
    this.logger = Logger.getInstance();
  }

  /**
   * Find the highest-priority unclaimed issue, atomically claim it, and
   * return enriched context for the agent.
   */
  async checkoutTask(agentId: string, options: CheckoutOptions): Promise<TaskCheckoutResult> {
    try {
      // Unpaid-debit settlement needs no registry read first: start both together.
      // A refusal below must not leave its rejection unhandled; whatever it
      // raises is re-thrown where awaited.
      const settlementRead = this.budgetService.settleUnpaidDebits(agentId);
      settlementRead.catch(() => undefined);

      const registry = await this.agentStore.listAgents();
      let agent = registry.find((a) => a.id === agentId);
      if (!agent) {
        return { success: false, code: "AGENT_NOT_FOUND", message: `Agent not found: ${agentId}` };
      }
      if (agent.parentAgentId) {
        return {
          success: false,
          code: "SUBAGENT_CANNOT_CHECKOUT",
          message: "Subagents inherit parent's task — use get_task_context with parent's task",
        };
      }

      if (agent.currentTaskId) {
        const heldNumber = parseTaskId(agent.currentTaskId);
        return {
          success: false,
          code: "TASK_ALREADY_HELD",
          issueNumber: heldNumber,
          issueTitle: agent.currentTaskTitle,
          message:
            `Agent already has a task checked out: ${agent.currentTaskTitle ?? agent.currentTaskId}` +
            `${heldNumber !== undefined ? ` (issue #${heldNumber})` : ""}. ` +
            `Continue it (get_task_context), or release_task / complete_task it before claiming another.`,
        };
      }

      // Pay any metered debit a tool call could not write to the registry
      // (see debitMeteredWithRetry). Until it is paid the budget below cannot
      // be trusted, so an unsettled debit refuses the checkout.
      const settlement = await settlementRead;
      // A paid debit changed the record the budget is read from.
      if (settlement.settledTokens > 0) agent = (await this.agentStore.getAgent(agentId)) ?? agent;
      if (settlement.outstanding.length > 0) {
        const owed = settlement.outstanding.reduce((sum, debit) => sum + debit.tokens, 0);
        return {
          success: false,
          code: "DEBITS_UNSETTLED",
          message:
            `Cannot check out: ${countOf(settlement.outstanding.length, "metered token debit")} totalling ${owed} tokens ` +
            `could not be written to the agent registry (last error: ${settlement.outstanding[0]?.error}). ` +
            `The budget cannot be enforced until they are recorded. Retry checkout_task shortly; if it keeps failing, ` +
            `check that the token has contents: write on the ${AGENT_REGISTRY_BRANCH} branch.`,
        };
      }

      // Budget gate. Without this, an agent flipped to 'budget_exhausted' by
      // recordUsage could simply check out again: step 4 below sets
      // the status to 'working' unconditionally, silently clearing the
      // exhausted state. `hardStop` defaults to true and enforced nothing.
      const budgetStatus = await this.budgetService.getBudgetStatus(agentId, agent);
      if (budgetStatus.isExhausted) {
        return {
          success: false,
          code: "BUDGET_EXHAUSTED",
          message:
            `Budget exhausted for ${budgetStatus.agentName}: ` +
            `${budgetStatus.usedTokens}/${budgetStatus.totalTokens} tokens used. ` +
            `Raise or reset the budget with agent_manage set_budget before checking out more work.`,
        };
      }

      // Refused checkouts never reach GitHub: the pool is read only now.
      const config = this.factory.getConfig();
      const pool = await this.readClaimPool(config.owner, config.repo, options);
      if (pool.error) return { success: false, code: "VIEW_UNUSABLE", message: pool.error };
      let issues = pool.issues;
      const viewOrder = pool.viewOrder;

      // A rejected task is held for its author while the window lasts: the
      // pool does not offer it to anyone else. A direct assignment is exempt.
      if (!options.issueNumber) {
        const held = tasksReservedForOthers(registry, agentId);
        if (held.size > 0) issues = issues.filter((i) => !held.has(i.number));
      }

      // PM direct assignment: if issueNumber is specified, claim that exact issue
      let candidate: { issue: IssueWithProject; rationale?: string } | null;
      if (options?.issueNumber) {
        const target = issues.find((i) => i.number === options.issueNumber);
        if (!target) {
          // The pool is the project's open items: a miss means the issue is not
          // an open item of that project.
          return {
            success: false,
            code: "ISSUE_NOT_IN_PROJECT",
            message: `Issue #${options.issueNumber} is not in project ${options.projectId} (or is not an open issue there)`,
          };
        }
        if (!this.selectProjectItem(target, options.projectId)) {
          return {
            success: false,
            code: "ISSUE_NOT_IN_PROJECT",
            message: `Issue #${options.issueNumber} is not in project ${options.projectId}`,
          };
        }
        const refusal = this.directAssignmentRefusal(
          target,
          this.selectProjectItem(target, options.projectId),
          options,
          new Set(issues.map((i) => i.number))
        );
        if (refusal) return { success: false, ...refusal };
        candidate = { issue: target, rationale: "PM direct assignment" };
      } else {
        const claimant = agent;
        // 2. Find an unclaimed issue via strategy
        const pick = async () =>
          options.reviewQueue
            ? this.pickCandidate(issues, options, claimant.capabilities, viewOrder)
            : options.strategy === "ai"
              ? await this.pickCandidateWithAI(issues, options, claimant, viewOrder)
              : this.pickCandidate(issues, options, claimant.capabilities, viewOrder);
        candidate = await pick();

        // A task tracked on several boards may be claimed on another one. That
        // is only visible per issue, so the chosen candidate is verified lazily.
        for (
          let checks = 0;
          candidate?.issue.onOtherBoards && checks < MAX_OTHER_BOARD_CHECKS;
          checks++
        ) {
          const picked = candidate.issue;
          const item = this.selectProjectItem(picked, options?.projectId);
          if (!item || !(await this.claimedOnAnotherBoard(picked.number, item.id))) break;
          issues = issues.filter((i) => i.number !== picked.number);
          candidate = await pick();
        }
      }
      if (!candidate) {
        return {
          success: false,
          code: "NO_TASK_AVAILABLE",
          message: options.reviewQueue
            ? "No task is awaiting review"
            : options.milestone
              ? `No unclaimed tasks available in milestone "${options.milestone}"`
              : "No unclaimed tasks available",
        };
      }

      // 3. Atomically claim via project field updates — verify the claim
      //    is still free immediately before writing to avoid TOCTOU races
      //    between concurrent agents.
      const projectItem = this.selectProjectItem(candidate.issue, options?.projectId);
      if (!projectItem) {
        return {
          success: false,
          code: "TASK_NOT_CLAIMABLE",
          message: `Task #${candidate.issue.number} is not claimable in the requested project`,
        };
      }

      const claimedAt = new Date().toISOString();
      const issueNumber = candidate.issue.number;

      // The registry arbitrates: its compare-and-swap lets exactly one of any
      // number of concurrent claimants take the issue. The board write below is
      // only the projection of that decision.
      const claim: IssueClaim = {
        issueNumber,
        agentId,
        claimedAt,
        kind: options.reviewQueue ? "review" : "work",
        projectId: projectItem.project.id,
        itemId: projectItem.id,
      };
      let acquisition = await this.agentStore.acquireIssueClaim(claim);
      if (!acquisition.acquired && !(await this.agentStore.getAgent(acquisition.holder.agentId))) {
        // The holder was deregistered: nobody can release its claim any more.
        await this.agentStore.releaseIssueClaim(issueNumber, [acquisition.holder.agentId]);
        acquisition = await this.agentStore.acquireIssueClaim(claim);
      }
      if (!acquisition.acquired) {
        return {
          success: false,
          code: "CLAIM_CONFLICT",
          message: `Task #${issueNumber} is held by ${acquisition.holder.agentId} — try again, or pick another task`,
        };
      }

      // The registry has decided; what the answer needs is read while the board
      // and the agent record are written. A claim that then fails discards both.
      const contextRead = (async (): Promise<AgentTaskContext | undefined> => {
        try {
          return await this.contextService.getTaskContext(
            candidate.issue.id,
            candidate.issue.number
          );
        } catch {
          return undefined; // non-fatal: the checkout itself succeeded
        }
      })();
      // Feedback from an earlier rejection lives on the issue itself; a resumed
      // or re-claimed task must hand it to the agent that now does the rework.
      const reworkRead = this.getReworkFeedback(candidate.issue.number).catch(() => undefined);

      // The board projection and the agent record are independent writes, so they
      // run together; a failure of either discards the claim (and the record's pointer).
      try {
        // After the first use in a process this is a no-op; a project that cannot be
        // provisioned is refused before the registry record is touched.
        await this.fieldProvisioner.ensure(projectItem.project.id);
      } catch (error) {
        await this.abandonClaim(issueNumber, agentId);
        if (
          error instanceof MissingAgentFieldError ||
          error instanceof AgentFieldProvisioningError
        ) {
          return { success: false, code: "PROJECT_FIELDS_MISSING", message: error.message };
        }
        throw error;
      }
      const projectionWrite = this.claimProjectItem(
        projectItem,
        issueNumber,
        agentId,
        claimedAt,
        claim.kind
      );
      // Field-level, on the record as stored now: a debit or budget change that
      // landed since it was read is kept.
      const recordWrite = this.agentStore.updateAgent(agentId, (fresh) => ({
        ...fresh,
        currentTaskId: String(candidate.issue.number),
        currentTaskTitle: candidate.issue.title,
        status: "working",
        lastHeartbeat: claimedAt,
        reworkReservation: undefined,
      }));
      const [projected, recorded] = await Promise.allSettled([projectionWrite, recordWrite]);
      if (projected.status === "rejected" || recorded.status === "rejected") {
        await this.abandonClaim(issueNumber, agentId);
        if (recorded.status === "fulfilled") {
          await this.dropLostTaskPointer(agentId, String(issueNumber));
        }
        if (projected.status === "rejected") {
          const error: unknown = projected.reason;
          if (
            error instanceof MissingAgentFieldError ||
            error instanceof AgentFieldProvisioningError
          ) {
            return { success: false, code: "PROJECT_FIELDS_MISSING", message: error.message };
          }
          throw error;
        }
        throw (recorded as PromiseRejectedResult).reason;
      }

      // 5. Enriched context
      const context = await contextRead;

      const labels = candidate.issue.labels.nodes.map((l) => l.name);

      // Publish domain event
      domainEventBus.publish(
        TaskCheckedOutEvent.create({
          agentId,
          issueNumber: candidate.issue.number,
          issueTitle: candidate.issue.title,
          strategy: options?.strategy ?? "highest_priority",
          selectionRationale: candidate.rationale,
          milestone: candidate.issue.milestone?.title,
          labels,
          branchSuggestion:
            context?.branchSuggestion ??
            buildBranchName(candidate.issue.number, candidate.issue.title),
        })
      );

      const reworkFeedback = await reworkRead;

      return {
        success: true,
        issueId: candidate.issue.id,
        issueNumber: candidate.issue.number,
        issueTitle: candidate.issue.title,
        issueBody: candidate.issue.body ?? "",
        labels,
        milestone: candidate.issue.milestone?.title,
        branchSuggestion:
          context?.branchSuggestion ??
          buildBranchName(candidate.issue.number, candidate.issue.title),
        claimedAt: new Date().toISOString(),
        selectionRationale: candidate.rationale,
        reworkFeedback,
        message: `Task #${candidate.issue.number} checked out successfully`,
      };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }

  /**
   * Release a task claim. The issue returns to unclaimed status and `reason`
   * is recorded on it, so the next claimant sees why.
   */
  async releaseTask(
    agentId: string,
    taskId: string,
    reason?: string
  ): Promise<{
    success: boolean;
    code?: TaskRefusalCode;
    message: string;
    warnings?: string[];
    /** The project the released task was on: the board to claim the next task from. */
    projectId?: string;
  }> {
    try {
      const issueNumber = parseTaskId(taskId);
      if (issueNumber === undefined) return invalidTaskId(taskId);

      const agent = await this.agentStore.getAgent(agentId);
      if (!agent) {
        return { success: false, code: "AGENT_NOT_FOUND", message: `Agent not found: ${agentId}` };
      }

      if (agent.currentTaskId !== taskId) {
        return {
          success: false,
          code: "NOT_TASK_OWNER",
          message: `Agent ${agentId} does not own task ${taskId}`,
        };
      }

      // Clear project fields before releasing the registry claim. If the
      // project update fails, keep the agent claim intact and return a
      // meaningful failure instead of pretending the task is claimable.
      let releasedProjectId: string | undefined;
      try {
        releasedProjectId = (await this.clearClaimFields(issueNumber, "released", [agentId]))
          .projectId;
      } catch (error) {
        if (error instanceof ClaimLostError) {
          await this.dropLostTaskPointer(agentId, taskId);
          return {
            success: false,
            code: "CLAIM_LOST",
            message:
              `Task ${taskId} is held by ${error.holder}, not by ${agentId}: its claim was left untouched ` +
              `and ${agentId} no longer holds the task.`,
          };
        }
        return {
          success: false,
          code: "RELEASE_FAILED",
          message: `Failed to release task ${taskId}: ${reasonOf(error)}`,
        };
      }

      // The agent record and the audit comment are independent writes.
      const warnings: string[] = [];
      await Promise.all([
        this.agentStore.updateAgent(agentId, (fresh) =>
          fresh.currentTaskId === taskId
            ? {
                ...fresh,
                currentTaskId: undefined,
                currentTaskTitle: undefined,
                status: statusAfterRelease(fresh),
              }
            : fresh
        ),
        this.commentBestEffort(
          issueNumber,
          [
            "## Agent Released Task",
            "",
            `**Agent:** ${agent.name} (\`${agentId}\`)`,
            `**Reason:** ${reason ?? "none given"}`,
            `**Released at:** ${new Date().toISOString()}`,
          ].join("\n"),
          warnings
        ),
      ]);

      // Publish domain event
      domainEventBus.publish(
        TaskReleasedEvent.create({
          agentId,
          issueNumber,
          reason: reason ?? "Agent released task",
        })
      );

      return {
        success: true,
        message: `Task ${taskId} released by agent ${agentId}`,
        projectId: releasedProjectId,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }

  /**
   * Mark a task as completed. Optionally close the issue, mention a PR, deregister children, and auto-checkout next.
   *
   * Success means the issue is closed (unless `closeIssue: false`) and the
   * board claim is cleared. If either write fails nothing is released and the
   * agent still holds the task, so `complete_task` can be retried.
   */
  async completeTask(
    agentId: string,
    taskId: string,
    summary: string,
    options?: {
      closeIssue?: boolean;
      prNumber?: number;
      autoCheckoutNext?: boolean;
      /**
       * The work was reviewed outside this loop: its PR is merged on GitHub (the
       * Copilot bridge). Server-side evidence only; never an agent-supplied flag.
       */
      reviewedByMerge?: boolean;
    }
  ): Promise<{
    success: boolean;
    code?: TaskRefusalCode;
    message: string;
    nextTask?: TaskCheckoutResult;
    /** Why no next task was checked out, when auto-checkout was asked for and produced none. */
    nextTaskUnavailable?: string;
    warnings?: string[];
    /** The project the completed task was on. */
    projectId?: string;
  }> {
    try {
      const issueNumber = parseTaskId(taskId);
      if (issueNumber === undefined) return invalidTaskId(taskId);

      const agent = await this.agentStore.getAgent(agentId);
      if (!agent) {
        return { success: false, code: "AGENT_NOT_FOUND", message: `Agent not found: ${agentId}` };
      }

      if (agent.currentTaskId !== taskId) {
        return {
          success: false,
          code: "NOT_TASK_OWNER",
          message: `Agent ${agentId} does not own task ${taskId}`,
        };
      }

      if (!options?.reviewedByMerge && (await this.opsPolicy.get()).workLoop.requireReview) {
        return {
          success: false,
          code: "REVIEW_REQUIRED",
          message:
            `Task ${taskId} cannot be completed directly: the work-loop policy requires a review. ` +
            `Submit it with submit_for_review; a different agent closes it with approve_task.`,
        };
      }

      // The issue is closed below, so the claim must be this agent's first: a
      // loser of a claim race must not close the winner's task.
      let projectId: string | undefined;
      try {
        projectId = (await this.resolveClaimItem(issueNumber, [agentId])).item?.projectId;
      } catch (error) {
        if (!(error instanceof ClaimLostError)) throw error;
        await this.dropLostTaskPointer(agentId, taskId);
        return {
          success: false,
          code: "CLAIM_LOST",
          message:
            `Task ${taskId} is held by ${error.holder}, not by ${agentId}: nothing was completed ` +
            `and ${agentId} no longer holds the task.`,
        };
      }

      const config = this.factory.getConfig();
      const octokit = this.factory.getOctokit();
      const warnings: string[] = [];

      // Close the issue unless explicitly opted out. Nothing is released
      // until this and the board update have both landed.
      if (options?.closeIssue !== false) {
        try {
          await octokit.rest.issues.update({
            owner: config.owner,
            repo: config.repo,
            issue_number: issueNumber,
            state: "closed",
          });
        } catch (error) {
          return {
            success: false,
            code: "CLOSE_FAILED",
            message:
              `Task ${taskId} NOT completed: issue #${issueNumber} could not be closed (${reasonOf(error)}). ` +
              `The agent still holds the task; retry complete_task.`,
          };
        }
      }

      try {
        await this.clearClaimFields(issueNumber, "completed", [agentId]);
      } catch (error) {
        return {
          success: false,
          code: error instanceof ClaimLostError ? "CLAIM_LOST" : "CLAIM_CLEAR_FAILED",
          message:
            `Task ${taskId} NOT completed: its board claim could not be cleared (${reasonOf(error)}). ` +
            `The agent still holds the task; retry complete_task.`,
        };
      }

      const commentLines = [
        `## Agent Work Completed`,
        "",
        `**Agent:** ${agent.name} (\`${agentId}\`)`,
        `**Summary:** ${summary}`,
      ];
      if (options?.prNumber) {
        commentLines.push(`**Pull Request:** #${options.prNumber}`);
      }
      commentLines.push(`**Completed at:** ${new Date().toISOString()}`);
      const commentWritten = this.commentBestEffort(issueNumber, commentLines.join("\n"), warnings);

      // Cascade: deregister child agents
      const children = await this.agentStore.getChildren(agentId);
      for (const child of children) {
        await this.agentStore.removeAgent(child.id).catch((error) => {
          warnings.push(`Could not deregister child agent ${child.id}: ${reasonOf(error)}`);
        });
      }

      // Update agent record
      await Promise.all([
        commentWritten,
        this.agentStore.updateAgent(agentId, (fresh) =>
          fresh.currentTaskId === taskId
            ? {
                ...fresh,
                currentTaskId: undefined,
                currentTaskTitle: undefined,
                status: statusAfterRelease(fresh),
              }
            : fresh
        ),
      ]);

      // Publish domain event
      domainEventBus.publish(
        TaskCompletedEvent.create({
          agentId,
          issueNumber,
          summary,
          prNumber: options?.prNumber,
          closeIssue: options?.closeIssue ?? true,
        })
      );

      // Auto-checkout next task unless explicitly opted out
      let nextTask: TaskCheckoutResult | undefined;
      let nextTaskUnavailable: string | undefined;
      if (options?.autoCheckoutNext !== false && projectId === undefined) {
        nextTaskUnavailable = "The completed task had no board item, so no next task was picked";
      } else if (options?.autoCheckoutNext !== false && projectId !== undefined) {
        try {
          const result = await this.checkoutTask(agentId, { projectId });
          if (result.success) {
            nextTask = result;
          } else {
            nextTaskUnavailable = result.message;
          }
        } catch (error) {
          nextTaskUnavailable = `Auto-checkout failed: ${reasonOf(error)}`;
        }
      }

      return {
        success: true,
        message: `Task ${taskId} completed by agent ${agentId}`,
        projectId,
        nextTask,
        ...(nextTaskUnavailable ? { nextTaskUnavailable } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }

  /**
   * Process a heartbeat from an agent.
   *
   * Hot/cold split: the beat of an agent that holds a task lands on the
   * claimed project item (`agent_heartbeat_at`, `agent_progress`,
   * `agent_work_branch`) — one writer per item, no registry commit. The
   * registry is written only when a cold field changes (status, current task)
   * or, for an agent holding no task, when its stored `lastHeartbeat` is older
   * than the stale threshold. History is not kept: only the latest beat exists.
   *
   * A project missing a field to write, or an item no longer claimed by the
   * agent, is reported as `success: false` with what to do about it.
   */
  async processHeartbeat(
    heartbeat: AgentHeartbeat
  ): Promise<{ success: boolean; code?: TaskRefusalCode; message: string; notice?: string }> {
    try {
      // A beat reports work in progress or a blocker. Handing work over is
      // submit_for_review: a "needs_review" beat would hide the claim from the
      // review queue and from reclaim.
      if (heartbeat.status === "needs_review") {
        return {
          success: false,
          code: "INVALID_HEARTBEAT_STATUS",
          message:
            `Heartbeat status "needs_review" is not accepted: report "working" or "blocked". ` +
            `Use submit_for_review to hand the work over or release_task to give it back.`,
        };
      }

      const registry = await this.agentStore.listAgents();
      const agent = registry.find((a) => a.id === heartbeat.agentId);
      if (!agent) {
        return {
          success: false,
          code: "AGENT_NOT_FOUND",
          message: `Agent not found: ${heartbeat.agentId}`,
        };
      }

      // A heartbeat names the task its agent (or an ancestor) holds. Any other
      // id would mint a phantom claim, so it is refused with the task actually held.
      if (heartbeat.taskId !== undefined) {
        if (parseTaskId(heartbeat.taskId) === undefined) return invalidTaskId(heartbeat.taskId);
        const byId = new Map(registry.map((a) => [a.id, a]));
        const holdsIt = claimantChain(agent, byId).some(
          (id) => byId.get(id)?.currentTaskId === heartbeat.taskId
        );
        if (!holdsIt) {
          return {
            success: false,
            code: "NOT_HOLDING_TASK",
            message:
              `Agent ${heartbeat.agentId} does not hold task ${heartbeat.taskId}` +
              `${agent.currentTaskId ? ` (it holds ${agent.currentTaskId})` : " (it holds no task)"}. ` +
              `Omit taskId to beat for the held task, or checkout_task first.`,
          };
        }
      }

      // A task submitted for review has no claim on the board by design: the
      // reviewer owns the next step. Beats are accepted, not recorded, and
      // must not reset the agent's needs_review status.
      if (agent.status === "needs_review" && agent.currentTaskId) {
        return {
          success: true,
          message: `Heartbeat acknowledged for agent ${heartbeat.agentId}`,
          notice: `Task ${agent.currentTaskId} is awaiting review; nothing was recorded. Wait for the verdict.`,
        };
      }

      // The board shows a blocked task and gets its in_progress back with the
      // next working beat. Only a change is written; the registry status
      // tells what the board was last told.
      const boardStatus =
        agent.status === "budget_exhausted"
          ? undefined
          : heartbeat.status === "blocked" && agent.status !== "blocked"
            ? "blocked"
            : heartbeat.status === "working" && agent.status === "blocked"
              ? "in_progress"
              : undefined;

      const taskId = heartbeat.taskId ?? agent.currentTaskId;
      const issueNumber = parseTaskId(taskId);
      if (issueNumber !== undefined) {
        const write = () =>
          this.heartbeats.writeHeartbeat({
            issueNumber,
            claimantIds: claimantChain(agent, new Map(registry.map((a) => [a.id, a]))),
            timestamp: heartbeat.timestamp,
            progress: heartbeat.progress,
            workBranch: heartbeat.currentBranch,
            boardStatus,
          });
        try {
          try {
            await write();
          } catch (error) {
            if (!(error instanceof MissingAgentFieldError)) throw error;
            // A legacy project: create the missing fields (additive), drop the
            // cached target that lacks them, and write once more.
            await this.fieldProvisioner.heal(error.projectId);
            this.heartbeats.forget(issueNumber);
            await write();
          }
        } catch (error) {
          if (
            error instanceof MissingAgentFieldError ||
            error instanceof ClaimNotHeldError ||
            error instanceof AgentFieldProvisioningError
          ) {
            return {
              success: false,
              code: error instanceof ClaimNotHeldError ? "CLAIM_LOST" : "PROJECT_FIELDS_MISSING",
              message: error.message,
            };
          }
          throw error;
        }
      }

      const staleMs = DEFAULT_HEARTBEAT_TIMEOUT_MINUTES * 60_000;
      // What this beat changes on the registry record. An exhausted budget is
      // not the agent's to overwrite: only a budget change clears it.
      const registryChange = (current: Agent): { exhausted: boolean; next?: Agent } => {
        const exhausted = current.status === "budget_exhausted";
        const status = exhausted ? current.status : heartbeat.status;
        const coldChanged = current.status !== status;
        const holdsTask = (heartbeat.taskId ?? current.currentTaskId) !== undefined;
        const idleStale = !holdsTask && ageMs(current.lastHeartbeat, Date.now()) >= staleMs;
        return coldChanged || idleStale
          ? { exhausted, next: { ...current, status, lastHeartbeat: heartbeat.timestamp } }
          : { exhausted };
      };
      let budgetExhausted = registryChange(agent).exhausted;
      // A beat that changes nothing cold costs no registry request at all.
      if (registryChange(agent).next) {
        await this.agentStore.updateAgent(agent.id, (fresh) => {
          const change = registryChange(fresh);
          budgetExhausted = change.exhausted;
          return change.next ?? fresh;
        });
      }

      // Publish domain event
      domainEventBus.publish(
        AgentHeartbeatEvent.create({
          agentId: heartbeat.agentId,
          status: heartbeat.status,
          progress: heartbeat.progress,
          progressSummary: heartbeat.progressSummary,
          currentBranch: heartbeat.currentBranch,
          estimatedCompletionMinutes: heartbeat.estimatedCompletionMinutes,
          blockerDescription: heartbeat.blockerDescription,
        })
      );

      // A subagent's beat keeps its parent alive. A parent holding the task is
      // covered by the item write above (the item names the root as claimant);
      // an idle parent only needs its registry beat refreshed when stale.
      if (agent.parentAgentId) {
        await this.refreshIdleHeartbeat(agent.parentAgentId, heartbeat.timestamp, staleMs);
      }

      if (budgetExhausted) {
        return {
          success: true,
          message: `Heartbeat processed for agent ${heartbeat.agentId}`,
          notice:
            "Budget exhausted: stop work now and call release_task. The agent stays budget_exhausted until its budget is raised or reset (agent_manage set_budget).",
        };
      }
      return { success: true, message: `Heartbeat processed for agent ${heartbeat.agentId}` };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }

  /** Refresh the registry `lastHeartbeat` of an agent that holds no task, when it has gone stale. */
  private async refreshIdleHeartbeat(
    agentId: string,
    timestamp: string,
    staleMs: number
  ): Promise<void> {
    try {
      await this.agentStore.updateAgent(agentId, (fresh) =>
        fresh.currentTaskId || ageMs(fresh.lastHeartbeat, Date.now()) < staleMs
          ? fresh
          : { ...fresh, lastHeartbeat: timestamp }
      );
    } catch (error) {
      // A parent deregistered meanwhile has nothing to keep alive.
      if (!(error instanceof AgentNotFoundError)) throw error;
    }
  }

  /**
   * Reclaim tasks from agents whose heartbeat has gone stale.
   *
   * Staleness of a working agent comes from its claimed item
   * (`agent_heartbeat_at`); the registry value is only a floor (it is set at
   * checkout and on cold changes, never newer than the item). A registry value
   * that is itself still fresh proves liveness, so only agents whose registry
   * value is stale are looked up on the board — one batched GraphQL request
   * per 25 candidate issues, nothing at all when no candidate exists. If that
   * read fails the sweep fails: reclaiming on the registry value alone could
   * un-claim live work.
   *
   * Each agent is judged against the stale limit of its role in the team
   * policy; `timeoutMinutes` is an explicit flat limit that overrides the
   * policy for every agent. `agentIds` narrows the sweep to those agents.
   *
   * A task submitted for review (`needs_review`) is never reclaimed: the
   * submitter has no heartbeat to send, and un-claiming it would unqueue the
   * review. An exhausted budget survives a reclaim. With `dryRun` nothing is
   * written; `details` lists what a real sweep would reclaim.
   */
  async reclaimStaleTasks(
    timeoutMinutes?: number,
    options?: { dryRun?: boolean; agentIds?: string[] }
  ): Promise<ReclaimResult> {
    const dryRun = options?.dryRun === true;
    try {
      // Never bootstrap the registry from a background sweep: if no registry
      // issue exists, there is nothing to reclaim (and we must not create
      // issues in a repo that never opted into the agent layer).
      if (!(await this.agentStore.registryExists())) {
        return { reclaimed: 0, dryRun, details: [], failures: [] };
      }

      const agents = await this.agentStore.listAgents();
      const now = Date.now();
      const stalePolicy = (await this.opsPolicy.get()).stale;
      const limitMinutes = (a: Agent): number =>
        timeoutMinutes ?? staleMinutesFor(stalePolicy, a.role);
      const details: StaleTaskDetail[] = [];
      const failures: ReclaimResult["failures"] = [];
      let reclaimedCount = 0;

      // Skip agents that never heartbeated. This intentionally includes
      // subagents (parentAgentId) that inherit the parent's task claim
      // without ever heartbeating themselves — their parent's heartbeat
      // governs the shared claim, and reclaiming the child would wrongly
      // un-claim the parent's task.
      const candidates = agents.filter(
        (a) =>
          a.currentTaskId &&
          !isExternalWorker(a) &&
          a.status !== "needs_review" &&
          (options?.agentIds === undefined || options.agentIds.includes(a.id)) &&
          a.lastHeartbeat &&
          ageMs(a.lastHeartbeat, now) >= limitMinutes(a) * 60_000
      );
      if (candidates.length === 0) {
        return { reclaimed: 0, dryRun, details: [], failures: [] };
      }

      const resolved = await this.heartbeatResolver.resolve(agents, candidates);
      const config = this.factory.getConfig();
      const octokit = this.factory.getOctokit();

      for (const agent of candidates) {
        const latest = resolved.get(agent.id)?.lastHeartbeat ?? agent.lastHeartbeat;
        const limit = limitMinutes(agent);
        if (ageMs(latest, now) < limit * 60_000) continue;

        const taskId = agent.currentTaskId as string;
        const detail: StaleTaskDetail = {
          agentId: agent.id,
          taskId,
          title: agent.currentTaskTitle,
          heartbeatAgeMinutes: Math.floor(ageMs(latest, now) / 60_000),
          staleAfterMinutes: limit,
          lastProgress: resolved.get(agent.id)?.progress,
        };
        if (dryRun) {
          details.push(detail);
          continue;
        }

        // Release the registry claim first, guarded against the agent having
        // moved on since it was judged stale.
        let released = false;
        try {
          await this.agentStore.updateAgent(agent.id, (fresh) => {
            released =
              fresh.currentTaskId === taskId &&
              fresh.status !== "needs_review" &&
              fresh.lastHeartbeat === agent.lastHeartbeat;
            return released
              ? {
                  ...fresh,
                  currentTaskId: undefined,
                  currentTaskTitle: undefined,
                  status: fresh.status === "budget_exhausted" ? "budget_exhausted" : "offline",
                }
              : fresh;
          });
        } catch (error) {
          if (error instanceof AgentNotFoundError) continue;
          throw error;
        }
        if (!released) continue;

        const issueNumber = parseInt(taskId, 10);
        if (!Number.isNaN(issueNumber)) {
          await this.clearClaimFields(issueNumber, "released", [agent.id]).catch((error) => {
            // Somebody else holds the issue now: the stale agent's pointer is
            // released above and the holder's claim stays untouched.
            if (error instanceof ClaimLostError) return;
            this.logger.warn(
              `Reclaimed task #${issueNumber} from ${agent.id} but could not clear its board claim`,
              error
            );
            failures.push({
              agentId: agent.id,
              taskId,
              reason: `board claim not cleared: ${reasonOf(error)}`,
            });
          });

          // Audit trail: humans and other agents see why the task was released.
          await octokit.rest.issues
            .createComment({
              owner: config.owner,
              repo: config.repo,
              issue_number: issueNumber,
              body: [
                "## Agent Task Auto-Reclaimed",
                "",
                `**Agent:** ${agent.name} (\`${agent.id}\`)`,
                `**Task:** #${taskId}`,
                `**Reason:** No heartbeat for more than ${limit} min`,
                `**Reclaimed at:** ${new Date().toISOString()}`,
                "",
                "The task has been returned to the unclaimed pool and can be picked up by another agent.",
              ].join("\n"),
            })
            .catch(() => {});
        }

        // Publish domain event
        domainEventBus.publish(
          TaskReclaimedEvent.create({
            issueNumber,
            previousAgentId: agent.id,
            reason: `No heartbeat for more than ${limit} min`,
          })
        );

        details.push(detail);
        reclaimedCount++;
      }

      return { reclaimed: reclaimedCount, dryRun, details, failures };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }

  // -----------------------------------------------------------------------
  // Review workflow
  // -----------------------------------------------------------------------

  /**
   * Submit a task for review. The issue's agent_status is moved to
   * `review` and the submitting agent enters `needs_review`. When the policy
   * requires a linked PR, the agent's newest work product must name a PR that
   * exists and closes the issue.
   */
  async submitForReview(
    agentId: string,
    taskId: string,
    summary?: string
  ): Promise<{ success: boolean; code?: TaskRefusalCode; message: string }> {
    try {
      const issueNumber = parseTaskId(taskId);
      if (issueNumber === undefined) return invalidTaskId(taskId);

      const agent = await this.agentStore.getAgent(agentId);
      if (!agent) {
        return { success: false, code: "AGENT_NOT_FOUND", message: `Agent not found: ${agentId}` };
      }
      if (agent.currentTaskId !== taskId) {
        return {
          success: false,
          code: "NOT_TASK_OWNER",
          message: `Agent ${agentId} does not own task ${taskId}`,
        };
      }

      if ((await this.opsPolicy.get()).workLoop.requireLinkedPr) {
        const refusal = await this.checkLinkedWorkProduct(agentId, taskId, issueNumber);
        if (refusal) return { success: false, ...refusal };
      }

      try {
        await this.clearClaimFields(issueNumber, "review", [agentId]);
      } catch (error) {
        if (!(error instanceof ClaimLostError)) throw error;
        await this.dropLostTaskPointer(agentId, taskId);
        return {
          success: false,
          code: "CLAIM_LOST",
          message:
            `Task ${taskId} is held by ${error.holder}, not by ${agentId}: nothing was submitted ` +
            `and ${agentId} no longer holds the task.`,
        };
      }
      // Record a structured comment so reviewers/humans can see the submission
      await this.commentBestEffort(
        issueNumber,
        `## Agent Work Submitted for Review\n\n**Agent:** ${agent.name} (\`${agentId}\`)\n${summary ? `**Summary:** ${summary}\n` : ""}**Submitted at:** ${new Date().toISOString()}`
      );

      await this.agentStore.updateAgent(agentId, (fresh) =>
        fresh.currentTaskId === taskId ? { ...fresh, status: "needs_review" } : fresh
      );

      // Publish domain event
      domainEventBus.publish(
        TaskSubmittedForReviewEvent.create({
          agentId,
          issueNumber,
          summary,
        })
      );

      return { success: true, message: `Task ${taskId} submitted for review by ${agentId}` };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }

  /**
   * Approve a reviewed task — completes it. The task must be awaiting review,
   * the reviewer must not be the agent that submitted it, and a verdict is
   * recorded once: a second approve/reject finds the task no longer in review.
   * Success means the issue is closed and the board claim cleared; on failure
   * nothing is released and the call can be retried.
   */
  async approveTask(
    reviewerId: string,
    taskId: string,
    summary?: string
  ): Promise<{
    success: boolean;
    code?: TaskRefusalCode;
    message: string;
    /** Agents that held the task and were released by the verdict (the submitter). */
    releasedAgentIds?: string[];
    warnings?: string[];
    /** The project the approved task was on: the board to take the next review from. */
    projectId?: string;
  }> {
    try {
      const issueNumber = parseTaskId(taskId);
      if (issueNumber === undefined) return invalidTaskId(taskId);

      const reviewer = await this.agentStore.getAgent(reviewerId);
      if (!reviewer) {
        return {
          success: false,
          code: "AGENT_NOT_FOUND",
          message: `Agent not found: ${reviewerId}`,
        };
      }

      const notReviewable = await this.checkReviewable(reviewer, taskId, issueNumber);
      if (notReviewable) return { success: false, ...notReviewable };

      const config = this.factory.getConfig();
      const octokit = this.factory.getOctokit();

      try {
        await octokit.rest.issues.update({
          owner: config.owner,
          repo: config.repo,
          issue_number: issueNumber,
          state: "closed",
        });
      } catch (error) {
        return {
          success: false,
          code: "CLOSE_FAILED",
          message:
            `Task ${taskId} NOT approved: issue #${issueNumber} could not be closed (${reasonOf(error)}). ` +
            `Nothing was changed; retry approve_task.`,
        };
      }
      let projectId: string | undefined;
      try {
        projectId = (
          await this.clearClaimFields(
            issueNumber,
            "completed",
            await this.taskHolderIds(taskId, reviewerId)
          )
        ).projectId;
      } catch (error) {
        return {
          success: false,
          code: error instanceof ClaimLostError ? "CLAIM_LOST" : "CLAIM_CLEAR_FAILED",
          message:
            `Task ${taskId} NOT fully approved: issue #${issueNumber} is closed but its board claim could not be cleared (${reasonOf(error)}). ` +
            `Retry approve_task.`,
        };
      }

      // Release the original submitting agent (the one still holding the task)
      const releasedAgentIds = await this.releaseTaskOwner(taskId, reviewerId, reviewer);

      const warnings: string[] = [];
      await this.commentBestEffort(
        issueNumber,
        `## Agent Work Approved\n\n**Reviewer:** ${reviewer.name} (\`${reviewerId}\`)\n${summary ? `**Note:** ${summary}\n` : ""}**Approved at:** ${new Date().toISOString()}`,
        warnings
      );

      // Publish domain event
      domainEventBus.publish(
        TaskApprovedEvent.create({
          issueNumber,
          reviewerId,
          summary,
        })
      );

      return {
        success: true,
        message: `Task ${taskId} approved by ${reviewerId}`,
        projectId,
        releasedAgentIds,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }

  /**
   * Reject a reviewed task — returns it to the unclaimed pool and records
   * the reviewer's feedback on the issue. The feedback comment is the only
   * place the next claimant reads it, so a failed comment fails the rejection
   * (nothing is released); feedback is therefore required. The task is held
   * for its author for {@link REWORK_RESERVATION_MINUTES} minutes. Same
   * review-state and author rules as approve.
   */
  async rejectTask(
    reviewerId: string,
    taskId: string,
    feedback: string
  ): Promise<{
    success: boolean;
    code?: TaskRefusalCode;
    message: string;
    /** Agents that held the task and were released by the verdict (the submitter). */
    releasedAgentIds?: string[];
    /** Until when the task is held for them: the pool offers it to nobody else. */
    reservedUntil?: string;
    /** The project the rejected task is on: the board its rework is claimed from. */
    projectId?: string;
  }> {
    try {
      const issueNumber = parseTaskId(taskId);
      if (issueNumber === undefined) return invalidTaskId(taskId);

      if (feedback === undefined || feedback.trim() === "") {
        return {
          success: false,
          code: "FEEDBACK_REQUIRED",
          message:
            `Task ${taskId} NOT rejected: a rejection needs feedback, the only thing the author reads to do the rework. ` +
            `Say what is wrong and what would make it acceptable, then reject again.`,
        };
      }

      const reviewer = await this.agentStore.getAgent(reviewerId);
      if (!reviewer) {
        return {
          success: false,
          code: "AGENT_NOT_FOUND",
          message: `Agent not found: ${reviewerId}`,
        };
      }

      const notReviewable = await this.checkReviewable(reviewer, taskId, issueNumber);
      if (notReviewable) return { success: false, ...notReviewable };

      const config = this.factory.getConfig();
      const octokit = this.factory.getOctokit();

      try {
        await octokit.rest.issues.createComment({
          owner: config.owner,
          repo: config.repo,
          issue_number: issueNumber,
          body: `## Agent Work Rejected\n\n**Reviewer:** ${reviewer.name} (\`${reviewerId}\`)\n**Feedback:** ${feedback}\n**Rejected at:** ${new Date().toISOString()}`,
        });
      } catch (error) {
        return {
          success: false,
          code: "FEEDBACK_NOT_RECORDED",
          message:
            `Task ${taskId} NOT rejected: the feedback could not be recorded on issue #${issueNumber} (${reasonOf(error)}). ` +
            `Nothing was changed; retry reject_task.`,
        };
      }
      let projectId: string | undefined;
      try {
        projectId = (
          await this.clearClaimFields(
            issueNumber,
            "unclaimed",
            await this.taskHolderIds(taskId, reviewerId)
          )
        ).projectId;
      } catch (error) {
        return {
          success: false,
          code: error instanceof ClaimLostError ? "CLAIM_LOST" : "CLAIM_CLEAR_FAILED",
          message:
            `Task ${taskId} NOT returned to the pool: its board claim could not be cleared (${reasonOf(error)}). ` +
            `Retry reject_task.`,
        };
      }

      // Release the original submitting agent so it can pick up new work, and
      // hold the task for it: the rework goes back to the author who has the context.
      const reservedUntil = new Date(
        Date.now() + REWORK_RESERVATION_MINUTES * 60_000
      ).toISOString();
      const releasedAgentIds = await this.releaseTaskOwner(taskId, reviewerId, reviewer, {
        reserveUntil: reservedUntil,
      });

      // Publish domain event
      domainEventBus.publish(
        TaskRejectedEvent.create({
          issueNumber,
          reviewerId,
          feedback,
        })
      );

      return {
        success: true,
        message: `Task ${taskId} rejected by ${reviewerId} and returned to pool`,
        projectId,
        releasedAgentIds,
        reservedUntil,
      };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }

  /**
   * The newest rejection feedback recorded on the task's own issue, if any.
   * Comments are read oldest-to-newest across every page and the last match
   * wins, so feedback is never lost behind a first page of old comments.
   */
  async getReworkFeedback(
    issueNumber: number
  ): Promise<{ body: string; rejectedAt: string } | undefined> {
    const config = this.factory.getConfig();
    const octokit = this.factory.getOctokit();
    const perPage = 100;
    let newest: { body: string; rejectedAt: string } | undefined;
    for (let page = 1; page <= 50; page++) {
      const { data } = await octokit.rest.issues.listComments({
        owner: config.owner,
        repo: config.repo,
        issue_number: issueNumber,
        per_page: perPage,
        page,
      });
      for (const comment of data) {
        if (comment.body?.includes("## Agent Work Rejected")) {
          newest = { body: comment.body, rejectedAt: comment.created_at };
        }
      }
      if (data.length < perPage) break;
    }
    return newest;
  }

  // -----------------------------------------------------------------------
  // Private helpers
  // -----------------------------------------------------------------------

  /**
   * Reset the agent that owns a task (used by the review approve/reject
   * flow so the submitting agent is released even though the reviewer
   * performs the transition). An exhausted budget survives the release; with
   * `reserveUntil`, every released submitter other than the reviewer gets the
   * task held for it until then.
   */
  private async releaseTaskOwner(
    taskId: string,
    reviewerId: string,
    reviewer: Agent,
    options?: { reserveUntil?: string }
  ): Promise<string[]> {
    const agents = await this.agentStore.listAgents();
    const ownerIds = new Set<string>();

    if (reviewer.currentTaskId === taskId) {
      ownerIds.add(reviewer.id);
    }
    for (const agent of agents) {
      if (agent.currentTaskId === taskId) {
        ownerIds.add(agent.id);
      }
    }

    for (const ownerId of ownerIds) {
      try {
        await this.agentStore.updateAgent(ownerId, (fresh) =>
          // Another writer may have moved the agent on since the listing.
          fresh.currentTaskId === taskId
            ? {
                ...fresh,
                currentTaskId: undefined,
                currentTaskTitle: undefined,
                status: statusAfterRelease(fresh),
                ...(options?.reserveUntil &&
                fresh.id !== reviewerId &&
                fresh.status === "needs_review"
                  ? { reworkReservation: { taskId, until: options.reserveUntil } }
                  : {}),
              }
            : fresh
        );
      } catch (error) {
        // An owner deregistered meanwhile no longer holds anything to release.
        if (!(error instanceof AgentNotFoundError)) throw error;
      }
    }
    return [...ownerIds];
  }

  /**
   * Resolve the named view, then read the claiming pool. A view that cannot be
   * used is reported as `error` before any pool query is paid for.
   */
  private async readClaimPool(
    owner: string,
    repo: string,
    options: CheckoutOptions
  ): Promise<{ issues: IssueWithProject[]; viewOrder?: ViewOrder; error?: string }> {
    let viewOrder: ViewOrder | undefined;
    if (!options.issueNumber) {
      const view = await this.resolveViewOrder(options);
      if (view.error) return { issues: [], error: view.error };
      viewOrder = view.order;
    }
    return { issues: await this.fetchPool(owner, repo, options, viewOrder), viewOrder };
  }

  /**
   * Why a task cannot be submitted for review when the policy requires a linked
   * PR, or `undefined` when it can: the submitter (or a subagent of it) must
   * have recorded a work product that names a PR existing and closing the issue.
   */
  private async checkLinkedWorkProduct(
    agentId: string,
    taskId: string,
    issueNumber: number
  ): Promise<{ code: TaskRefusalCode; message: string } | undefined> {
    const children = await this.agentStore.getChildren(agentId);
    const authors = new Set([agentId, ...children.map((c) => c.id)]);
    const newest = (await this.workProducts.listForIssue(issueNumber))
      .filter((p) => authors.has(p.agentId))
      .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))[0];
    if (newest?.prNumber === undefined) {
      return {
        code: "PR_REQUIRED",
        message:
          `Task ${taskId} cannot go to review without a linked pull request: open a PR that closes #${issueNumber}, ` +
          `record it with agent_manage submit_work_product (prNumber), then submit again.`,
      };
    }
    const link = await checkPrLinksIssue(this.factory, issueNumber, newest.prNumber);
    return link.ok ? undefined : { code: link.code, message: link.message };
  }

  /**
   * Why `taskId` cannot receive a review verdict from `reviewer`, or
   * `undefined` when it can: it must be awaiting review (a submitter holding
   * it in `needs_review`, or the board status `review`) and the reviewer must
   * not be the agent that submitted it.
   */
  private async checkReviewable(
    reviewer: Agent,
    taskId: string,
    issueNumber: number
  ): Promise<{ code: TaskRefusalCode; message: string } | undefined> {
    const agents = await this.agentStore.listAgents();
    const submitters = agents.filter(
      (a) => a.currentTaskId === taskId && a.status === "needs_review"
    );
    if (
      submitters.some((a) => a.id === reviewer.id) ||
      (reviewer.currentTaskId === taskId && reviewer.status === "needs_review")
    ) {
      return {
        code: "SELF_REVIEW",
        message: `Agent ${reviewer.id} submitted task ${taskId} and cannot review its own work; a different agent must approve or reject it.`,
      };
    }
    if (submitters.length > 0) return undefined;

    const board = await this.readBoardStatus(issueNumber);
    if (board === "review") return undefined;
    return {
      code: "NOT_IN_REVIEW",
      message:
        `Task ${taskId} is not awaiting review (board status: ${board ?? "none"}). ` +
        `It was never submitted with submit_for_review, or a verdict has already been recorded.`,
    };
  }

  /** The `agent_status` value on the issue's first project item, if it has one. */
  private async readBoardStatus(issueNumber: number): Promise<string | undefined> {
    const config = this.factory.getConfig();
    const resp = await this.factory.graphql<{
      repository: {
        issue: {
          projectItems: { nodes: Array<{ fieldValues?: { nodes: ProjectItemFieldValue[] } }> };
        } | null;
      };
    }>(
      `
      query($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
          issue(number: $number) {
            projectItems(includeArchived: true, first: 1) {
              nodes {
                fieldValues(first: 30) {
                  nodes {
                    ... on ProjectV2ItemFieldSingleSelectValue { field { ... on ProjectV2SingleSelectField { name } } name }
                  }
                }
              }
            }
          }
        }
      }
    `,
      { owner: config.owner, repo: config.repo, number: issueNumber }
    );
    const item = resp.repository.issue?.projectItems.nodes[0];
    return item?.fieldValues?.nodes.find((fv) => fv.field?.name === AGENT_FIELDS.STATUS)?.name;
  }

  /** Post an audit comment; a failure is logged and reported through `warnings`, never thrown. */
  private async commentBestEffort(
    issueNumber: number,
    body: string,
    warnings?: string[]
  ): Promise<void> {
    const config = this.factory.getConfig();
    try {
      await this.factory.getOctokit().rest.issues.createComment({
        owner: config.owner,
        repo: config.repo,
        issue_number: issueNumber,
        body,
      });
    } catch (error) {
      this.logger.warn(`Could not comment on issue #${issueNumber}`, error);
      warnings?.push(
        `Could not record the audit comment on issue #${issueNumber}: ${reasonOf(error)}`
      );
    }
  }

  /**
   * The order of the named view the caller claims from.
   *
   * No view named: nothing to resolve. A view the caller named but that cannot
   * be used (no projectId, not found, unreadable) is an `error` — silently
   * claiming from the wrong pool is worse than refusing. A view with no sort
   * leaves the claim to the strategy.
   */
  private async resolveViewOrder(
    options: CheckoutOptions
  ): Promise<{ order?: ViewOrder; error?: string }> {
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
   * bounded pool.
   */
  private async fetchPool(
    owner: string,
    repo: string,
    options: CheckoutOptions,
    viewOrder?: ViewOrder
  ): Promise<IssueWithProject[]> {
    const { projectId } = options;
    let query = PROJECT_POOL_QUERY;
    const all: IssueWithProject[] = [];
    let cursor: string | null | undefined;
    let claimable = 0;

    for (let page = 0; page < MAX_PROJECT_POOL_PAGES; page++) {
      let nodes: IssueWithProject[];
      let pageInfo: PoolPageInfo | undefined;
      try {
        const resp = await this.factory.graphql<ProjectPoolResponse>(query, {
          projectId,
          cursor: cursor ?? undefined,
        });
        const items = resp.node?.items;
        if (!items) throw new Error(`Project ${projectId} not found or not accessible`);
        nodes = items.nodes.flatMap((item) => toPoolIssue(item, projectId, owner, repo) ?? []);
        pageInfo = items.pageInfo;
      } catch (error) {
        // A schema that does not know `Issue.blockedBy` / `issueType` /
        // `subIssuesSummary` rejects the whole query. Retry without the native
        // edges: label/body blocker parsing and the `type:` label still apply.
        if (query !== PROJECT_POOL_QUERY_WITHOUT_NATIVE_EDGES && isMissingNativeCapability(error)) {
          query = PROJECT_POOL_QUERY_WITHOUT_NATIVE_EDGES;
          continue;
        }
        throw error;
      }
      all.push(...nodes);

      if (options?.issueNumber) {
        if (nodes.some((n) => n.number === options.issueNumber)) break;
      } else if (!viewOrder) {
        const open = new Set(all.map((i) => i.number));
        claimable += nodes.filter((i) => this.isPoolCandidate(i, options, open)).length;
        if (claimable >= CANDIDATE_TARGET) break;
      }

      if (!pageInfo?.hasNextPage || !pageInfo.endCursor) break;
      cursor = pageInfo.endCursor;
    }

    return all;
  }

  /** Whether `issue` would survive the candidate filters; used only to decide when to stop paging. */
  private isPoolCandidate(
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

  /** Whether the issue is claimed on a board other than `selectedItemId`'s (one small request). */
  private async claimedOnAnotherBoard(
    issueNumber: number,
    selectedItemId: string
  ): Promise<boolean> {
    const config = this.factory.getConfig();
    const resp = await this.factory.graphql<{
      repository: {
        issue: {
          projectItems: {
            nodes: Array<{ id: string; fieldValues: { nodes: ProjectItemFieldValue[] } }>;
          };
        } | null;
      };
    }>(
      `
      query($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
          issue(number: $number) {
            projectItems(includeArchived: true, first: 20) {
              nodes {
                id
                fieldValues(first: 20) {
                  nodes {
                    ... on ProjectV2ItemFieldTextValue { field { ... on ProjectV2Field { name } } text }
                  }
                }
              }
            }
          }
        }
      }
    `,
      { owner: config.owner, repo: config.repo, number: issueNumber }
    );
    return (resp.repository.issue?.projectItems.nodes ?? []).some(
      (item) =>
        item.id !== selectedItemId &&
        item.fieldValues.nodes.some((fv) => fv.field?.name === AGENT_FIELDS.CLAIMED_BY && fv.text)
    );
  }

  /**
   * AI-assisted candidate selection. Ranks the claimable pool with the
   * LLM (Vercel AI SDK `generateText` with `Output.object`) when a model is available, and
   * gracefully falls back to deterministic priority+skills ranking when
   * AI is unavailable or the call fails.
   */
  private async pickCandidateWithAI(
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

      const { generateText, Output } = await import("ai");
      const { z } = await import("zod");

      const schema = z.object({
        issueNumber: z.number().int().positive(),
        rationale: z.string().describe("One or two sentences explaining the selection"),
      });

      const { output: object } = await generateText({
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
  private pickCandidate(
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
  private sortByViewOrder(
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
  private pickFromState(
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

  /**
   * Project the registry's claim onto the board item: one request carries every
   * field write. The registry's compare-and-swap already decided who holds the
   * issue, so there is no read before or after the write to race against.
   */
  private async claimProjectItem(
    item: ProjectItemNode,
    issueNumber: number,
    agentId: string,
    claimedAt: string,
    kind: IssueClaim["kind"]
  ): Promise<void> {
    const projectId = item.project.id;
    let fields = await this.loadFieldMap(projectId);
    // A cached map predates a field setup: read the project's fields once more.
    if (!fields.has(AGENT_FIELDS.HEARTBEAT_AT)) fields = await this.loadFieldMap(projectId, true);

    // Fail before any write: a project without the heartbeat field cannot
    // carry hot state, and silently skipping it would let reclaim treat live
    // work as stale.
    const heartbeatField = fields.get(AGENT_FIELDS.HEARTBEAT_AT);
    if (!heartbeatField) throw new MissingAgentFieldError(projectId, [AGENT_FIELDS.HEARTBEAT_AT]);

    const writes: FieldWrite[] = [];
    const claimedByField = fields.get(AGENT_FIELDS.CLAIMED_BY);
    if (claimedByField) writes.push({ fieldId: claimedByField.id, text: agentId });
    const claimedAtField = fields.get(AGENT_FIELDS.CLAIMED_AT);
    if (claimedAtField) writes.push({ fieldId: claimedAtField.id, text: claimedAt });
    // Reclaim reads staleness from the item, so a claim that has not beaten
    // yet must already carry a heartbeat.
    writes.push({ fieldId: heartbeatField.id, text: claimedAt });
    // A reviewer's claim leaves the item in 'review': the work is still awaiting its verdict.
    const statusField = fields.get(AGENT_FIELDS.STATUS);
    const inProgress = statusField?.options?.find((o) => o.name === "in_progress");
    if (kind === "work" && statusField && inProgress) {
      writes.push({ fieldId: statusField.id, optionId: inProgress.id });
    }

    await this.writeItemFields(projectId, item.id, writes);
    // The first heartbeat of this task then needs no item or field read.
    this.heartbeats.remember(issueNumber, {
      projectId,
      itemId: item.id,
      fields: [...fields.values()],
    });
  }

  private selectProjectItem(
    issue: IssueWithProject,
    projectId?: string
  ): ProjectItemNode | undefined {
    if (projectId) {
      return issue.projectItems.nodes.find((item) => item.project.id === projectId);
    }
    return issue.projectItems.nodes[0];
  }

  /**
   * Free an orphan claim on `taskId`: a registry claim and/or board
   * `agent_claimed_by` whose holder no longer holds the task (the holder was
   * deregistered, or a checkout died between its board write and its agent
   * update). Nobody could release such a claim, so the issue stays out of the
   * pool.
   *
   * Never frees a claim a registered agent still holds (`CLAIM_HELD`): that one
   * is released by its holder (`release_task`) or reclaimed when stale. With
   * `dryRun` nothing is written and `released` lists what would be freed.
   */
  async releaseOrphanClaim(
    taskId: string,
    options: { projectId?: string; dryRun?: boolean } = {}
  ): Promise<OrphanClaimRelease> {
    const dryRun = options.dryRun === true;
    const refuse = (code: TaskRefusalCode, message: string): OrphanClaimRelease => ({
      success: false,
      dryRun,
      code,
      message,
      released: [],
      failures: [],
    });
    try {
      const issueNumber = parseTaskId(taskId);
      if (issueNumber === undefined)
        return { ...invalidTaskId(taskId), dryRun, released: [], failures: [] };

      const record = await this.agentStore.getIssueClaim(issueNumber);
      const boardClaims = (await this.readClaimItems(issueNumber)).filter(
        (item) =>
          item.claimant !== undefined &&
          (options.projectId === undefined || item.projectId === options.projectId)
      );
      const holders = new Set<string>();
      if (record) holders.add(record.agentId);
      for (const item of boardClaims) if (item.claimant) holders.add(item.claimant);
      if (holders.size === 0) {
        return {
          success: true,
          dryRun,
          message: `Nothing holds task ${taskId}: no registry claim and no board claim`,
          released: [],
          failures: [],
        };
      }

      for (const holder of holders) {
        const agent = await this.agentStore.getAgent(holder);
        if (agent?.currentTaskId === taskId) {
          return refuse(
            "CLAIM_HELD",
            `${holder} still holds task ${taskId}: it is not an orphan. ${holder} releases it with release_task; ` +
              `if ${holder} is silent, reclaim_stale frees it once it is stale.`
          );
        }
      }

      const released: OrphanClaimRelease["released"] = [
        ...(record ? [{ layer: "registry" as const, holder: record.agentId }] : []),
        ...boardClaims.map((item) => ({
          layer: "board" as const,
          holder: item.claimant as string,
          projectId: item.projectId,
          itemId: item.id,
        })),
      ];
      if (dryRun) {
        return {
          success: true,
          dryRun,
          message: `Would free ${countOf(released.length, "orphan claim")} on task ${taskId}`,
          released,
          failures: [],
        };
      }

      const failures: OrphanClaimRelease["failures"] = [];
      const status = record?.kind === "review" ? "review" : "unclaimed";
      for (const item of boardClaims) {
        try {
          await this.clearBoardClaim(item.projectId, item.id, status);
        } catch (error) {
          failures.push({ target: `board item ${item.id}`, reason: reasonOf(error) });
        }
      }
      this.heartbeats.forget(issueNumber);
      if (record) {
        try {
          await this.agentStore.releaseIssueClaim(issueNumber, [record.agentId]);
        } catch (error) {
          failures.push({ target: "registry claim", reason: reasonOf(error) });
        }
      }
      return {
        success: failures.length === 0,
        dryRun,
        ...(failures.length > 0 ? { code: "RELEASE_FAILED" as const } : {}),
        message:
          failures.length === 0
            ? `Freed ${countOf(released.length, "orphan claim")} on task ${taskId}`
            : `Freed part of the orphan claim on task ${taskId}; retry release_claim for the rest`,
        released,
        failures,
      };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }

  /** Every board item of the issue with the agent that claims it (`agent_claimed_by`), if any. */
  private async readClaimItems(
    issueNumber: number
  ): Promise<Array<{ id: string; projectId: string; claimant?: string }>> {
    const config = this.factory.getConfig();
    const resp = await this.factory.graphql<{
      repository: {
        issue: {
          projectItems: {
            nodes: Array<{
              id: string;
              project: { id: string };
              fieldValues?: { nodes: ProjectItemFieldValue[] };
            }>;
          };
        } | null;
      };
    }>(
      `
      query($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
          issue(number: $number) {
            projectItems(includeArchived: true, first: 100) {
              nodes {
                id
                project { id }
                fieldValues(first: 30) {
                  nodes {
                    ... on ProjectV2ItemFieldTextValue { field { ... on ProjectV2Field { name } } text }
                  }
                }
              }
            }
          }
        }
      }
    `,
      { owner: config.owner, repo: config.repo, number: issueNumber }
    );

    return (resp.repository.issue?.projectItems.nodes ?? []).map((node) => ({
      id: node.id,
      projectId: node.project.id,
      claimant:
        node.fieldValues?.nodes.find((fv) => fv.field?.name === AGENT_FIELDS.CLAIMED_BY)?.text ||
        undefined,
    }));
  }

  /**
   * Where `issueNumber`'s claim lives on the boards, as seen by `holders`.
   *
   * The registry claim names the holder and the board item it was projected
   * onto; the board's `agent_claimed_by` is checked too, so a claim that only
   * exists on a board (it predates the registry claim, or the registry write
   * was lost) is attributed correctly. With nobody holding the issue the item
   * the claim was recorded on (else the first one) is returned, so a status
   * write is still applied idempotently.
   *
   * @throws {ClaimLostError} when the registry claim or a board item's
   *   `agent_claimed_by` names an agent that is not one of `holders`.
   */
  private async resolveClaimItem(
    issueNumber: number,
    holders: readonly string[]
  ): Promise<{
    record?: IssueClaim;
    item?: { id: string; projectId: string };
  }> {
    const [record, items] = await Promise.all([
      this.agentStore.getIssueClaim(issueNumber),
      this.readClaimItems(issueNumber),
    ]);
    if (record && !holders.includes(record.agentId)) {
      throw new ClaimLostError(issueNumber, record.agentId);
    }

    let chosen = items.find(
      (node) => node.claimant !== undefined && holders.includes(node.claimant)
    );
    if (!chosen) {
      const foreign = items.find((node) => node.claimant !== undefined);
      if (foreign?.claimant !== undefined) throw new ClaimLostError(issueNumber, foreign.claimant);
      chosen = items.find((node) => node.id === record?.itemId) ?? items[0];
    }
    return {
      record,
      item: chosen ? { id: chosen.id, projectId: chosen.projectId } : undefined,
    };
  }

  /**
   * Clear the claim of `holders` on `issueNumber`'s board item and set its
   * status, then drop the registry claim.
   *
   * Owner- and board-conditional: only an item claimed by one of `holders`
   * (the board the claim was written to, not whichever board lists first) is
   * touched, and a claim held by anybody else is left alone.
   * `"released"` is a release or reclaim: a reviewer's claim goes back to
   * `review`, anything else back to the pool. Idempotent, so a retry after a
   * partial failure completes it.
   *
   * @throws {ClaimLostError} when somebody other than `holders` holds the issue.
   */
  private async clearClaimFields(
    issueNumber: number,
    requestedStatus: "unclaimed" | "completed" | "review" | "released",
    holders: readonly string[]
  ): Promise<{ projectId?: string }> {
    const { record, item } = await this.resolveClaimItem(issueNumber, holders);
    const newStatus =
      requestedStatus === "released"
        ? record?.kind === "review"
          ? "review"
          : "unclaimed"
        : requestedStatus;

    if (item) {
      await this.clearBoardClaim(item.projectId, item.id, newStatus);
    }
    this.heartbeats.forget(issueNumber);
    if (record) await this.agentStore.releaseIssueClaim(issueNumber, holders);
    return { projectId: item?.projectId };
  }

  /** Clear the claim and hot fields of one board item and set its status. */
  private async clearBoardClaim(
    projectId: string,
    itemId: string,
    newStatus: "unclaimed" | "completed" | "review"
  ): Promise<void> {
    const fields = await this.loadFieldMap(projectId);
    const writes: FieldWrite[] = [];

    // Clear the claim, and the hot heartbeat state with it, so a board never
    // shows a finished task as freshly beating.
    for (const name of [
      AGENT_FIELDS.CLAIMED_BY,
      AGENT_FIELDS.CLAIMED_AT,
      AGENT_FIELDS.HEARTBEAT_AT,
      AGENT_FIELDS.PROGRESS,
    ]) {
      const field = fields.get(name);
      if (field) writes.push({ fieldId: field.id });
    }

    const statusField = fields.get(AGENT_FIELDS.STATUS);
    const option = statusField?.options?.find((o) => o.name === newStatus);
    if (statusField && option) writes.push({ fieldId: statusField.id, optionId: option.id });

    await this.writeItemFields(projectId, itemId, writes);
  }

  /**
   * Why a PM assignment of `issue` (checkout with an explicit issue number)
   * must be refused: the same eligibility the pool applies. The task has to be
   * free on the board (status `unclaimed`, or `review` for a reviewer) and,
   * unless the caller passes `skipBlocked: false`, have no open blocker.
   */
  private directAssignmentRefusal(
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
            code: "TASK_NOT_CLAIMABLE",
            message: `Task #${issue.number} is not awaiting review (board status: ${status ?? "none"})`,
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

  /**
   * Undo a checkout whose board write or agent update did not land: clear any
   * board claim the agent wrote and drop its registry claim. Best effort, never
   * throws: the caller is already reporting the original failure.
   */
  private async abandonClaim(
    issueNumber: number,
    agentId: string,
    options: { clearBoard?: boolean } = {}
  ): Promise<void> {
    try {
      if (options.clearBoard !== false) {
        await this.clearClaimFields(issueNumber, "released", [agentId]);
      } else {
        await this.agentStore.releaseIssueClaim(issueNumber, [agentId]);
      }
    } catch (error) {
      this.logger.warn(`Could not roll back the claim of ${agentId} on #${issueNumber}`, error);
      await this.agentStore.releaseIssueClaim(issueNumber, [agentId]).catch(() => undefined);
    }
  }

  /**
   * Ids of the agents that may hold `taskId`'s claim during a review verdict:
   * every agent whose registry record points at it, plus `extra`.
   */
  private async taskHolderIds(taskId: string, ...extra: string[]): Promise<string[]> {
    const agents = await this.agentStore.listAgents();
    return [
      ...new Set([...extra, ...agents.filter((a) => a.currentTaskId === taskId).map((a) => a.id)]),
    ];
  }

  /**
   * An agent whose claim on `taskId` is gone (somebody else holds the issue)
   * still has the task in its own record. Drop that pointer so it is not stuck
   * with a task it can neither work on nor release; the holder is untouched.
   */
  private async dropLostTaskPointer(agentId: string, taskId: string): Promise<void> {
    await this.agentStore
      .updateAgent(agentId, (fresh) =>
        fresh.currentTaskId === taskId
          ? {
              ...fresh,
              currentTaskId: undefined,
              currentTaskTitle: undefined,
              status: statusAfterRelease(fresh),
            }
          : fresh
      )
      .catch((error) => {
        if (!(error instanceof AgentNotFoundError)) throw error;
      });
  }

  /** Project fields by name; cached for a few minutes (`fresh` re-reads after a setup changed them). */
  private async loadFieldMap(projectId: string, fresh = false): Promise<Map<string, FieldNode>> {
    const cached = fieldMaps.get(projectId);
    if (!fresh && cached && cached.expiresAt > Date.now()) return cached.map;
    const resp = await this.factory.graphql<ListFieldsResponse>(LIST_FIELDS_QUERY, {
      projectId,
    });
    const map = new Map(resp.node.fields.nodes.map((f) => [f.name, f]));
    fieldMaps.set(projectId, { map, expiresAt: Date.now() + FIELD_MAP_TTL_MS });
    return map;
  }

  /**
   * Apply every field write to one board item in ONE request (the mutations of
   * a document run in order). A failure drops the cached field map: the ids it
   * holds may be stale.
   */
  private async writeItemFields(
    projectId: string,
    itemId: string,
    writes: readonly FieldWrite[]
  ): Promise<void> {
    if (writes.length === 0) return;
    const declarations: string[] = [];
    const mutations: string[] = [];
    const variables: Record<string, string> = { projectId, itemId };
    writes.forEach((write, i) => {
      variables[`f${i}`] = write.fieldId;
      const value = write.text ?? write.optionId;
      if (value !== undefined) {
        const key = write.text !== undefined ? "text" : "singleSelectOptionId";
        variables[`v${i}`] = value;
        declarations.push(`$f${i}: ID!, $v${i}: String!`);
        mutations.push(
          `w${i}: updateProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $f${i}, value: { ${key}: $v${i} } }) { projectV2Item { id } }`
        );
      } else {
        declarations.push(`$f${i}: ID!`);
        mutations.push(
          `w${i}: clearProjectV2ItemFieldValue(input: { projectId: $projectId, itemId: $itemId, fieldId: $f${i} }) { projectV2Item { id } }`
        );
      }
    });
    try {
      await this.factory.graphql(
        `mutation($projectId: ID!, $itemId: ID!, ${declarations.join(", ")}) {\n${mutations.join("\n")}\n}`,
        variables
      );
    } catch (error) {
      fieldMaps.delete(projectId);
      throw error;
    }
  }
}

/** One field write on a board item: set `text`, select `optionId`, or (neither) clear. */
interface FieldWrite {
  fieldId: string;
  text?: string;
  optionId?: string;
}

/** How long a project's field ids are trusted before they are read again. */
const FIELD_MAP_TTL_MS = 5 * 60_000;

/**
 * Project field ids and options by project: stable between setups. Process-wide like
 * {@link AgentFieldProvisioner}'s memo, because the tool executors build a service per
 * call: a per-instance cache would never be hit by the next checkout, heartbeat or release.
 */
const fieldMaps = new Map<string, { map: Map<string, FieldNode>; expiresAt: number }>();

/** The issues held for the rework of another agent (an unexpired rejection hold). */
function tasksReservedForOthers(agents: readonly Agent[], agentId: string): Set<number> {
  const now = Date.now();
  const held = new Set<number>();
  for (const other of agents) {
    const reservation = other.reworkReservation;
    if (other.id === agentId || !reservation) continue;
    if (new Date(reservation.until).getTime() <= now) continue;
    const issueNumber = parseTaskId(reservation.taskId);
    if (issueNumber !== undefined) held.add(issueNumber);
  }
  return held;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildBranchName(issueNumber: number, title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  return `agent/${issueNumber}-${slug}`;
}

// ---------------------------------------------------------------------------
// Pure scoring helpers
// ---------------------------------------------------------------------------

/**
 * Priority score derived from issue labels.
 * Supports both `P0`-`P3` and `priority:critical|high|medium|low` conventions.
 */
function labelPriorityScore(labels: string[]): number {
  let score = 0;
  for (const label of labels) {
    const normalized = label.toLowerCase();
    if (
      /^p0$/.test(normalized) ||
      normalized.includes("priority:critical") ||
      normalized.includes("priority:urgent")
    )
      score = Math.max(score, 4);
    else if (/^p1$/.test(normalized) || normalized.includes("priority:high"))
      score = Math.max(score, 3);
    else if (/^p2$/.test(normalized) || normalized.includes("priority:medium"))
      score = Math.max(score, 2);
    else if (/^p3$/.test(normalized) || normalized.includes("priority:low"))
      score = Math.max(score, 1);
  }
  return score;
}

/** Whether `issue` declares blockers that are still open (see {@link issueHasOpenBlocker}). */
function hasOpenBlocker(issue: IssueWithProject, openNumbers: Set<number>): boolean {
  return issueHasOpenBlocker(
    { body: issue.body, labels: issue.labels.nodes.map((l) => l.name), blockedBy: issue.blockedBy },
    openNumbers
  );
}

/**
 * The task is held by an agent other than the one acting on it: the registry
 * claim, or the board's `agent_claimed_by`, names someone else. The holder's
 * claim is left as it is.
 */
export class ClaimLostError extends Error {
  readonly issueNumber: number;
  readonly holder: string;

  constructor(issueNumber: number, holder: string) {
    super(`Task #${issueNumber} is held by ${holder}, not by the acting agent`);
    this.name = "ClaimLostError";
    this.issueNumber = issueNumber;
    this.holder = holder;
  }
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
