import type { Agent, WorkProduct } from "../../domain/agent-orchestration-types";
import type { AgentStore } from "../../infrastructure/agent/AgentStore";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import { resolveProjectId } from "../project/default-project";
import { mapErrorToMCPError } from "../utils/ErrorMapper";
import type { TaskCheckoutService } from "./TaskCheckoutService";
import type { WorkProductService } from "./WorkProductService";

/**
 * GitHub Copilot coding agent as an external worker (feature-flagged,
 * `COPILOT_AGENT_ENABLED`).
 *
 * Copilot is not an MCP client: it never calls `checkout_task` or sends a
 * heartbeat. It works when an issue is assigned to the `copilot-swe-agent`
 * bot and answers with a pull request. This service bridges the two worlds:
 *
 *  - `delegate` claims the issue in the pool for a synthetic agent
 *    (`copilot-<issue number>`) so the pool, insights and dashboard see it,
 *    then assigns the issue to the bot;
 *  - `status` is the read-only view: the linked PR and the state it implies;
 *  - `sync` records the PR as a work product and moves the task: ready PR ->
 *    review queue, merged PR -> completed, PR closed unmerged -> back to the pool.
 *
 * One synthetic agent per issue, because an agent holds one task and Copilot
 * works many issues at once. The synthetic agent is removed when its task is
 * completed or released.
 *
 * API facts (docs.github.com, "Using Copilot cloud agent via the API", public
 * preview): the actor is found in `repository.suggestedActors(capabilities:
 * [CAN_BE_ASSIGNED])` with login `copilot-swe-agent`; it is assigned with
 * `addAssigneesToAssignable`; the token must be a user token (PAT, OAuth or a
 * GitHub App user-to-server token), never an installation token. Not verified
 * against a live Copilot plan.
 */

/** GraphQL login of the Copilot coding agent bot. */
export const COPILOT_ACTOR_LOGIN = "copilot-swe-agent";

/** Needed by the assignment mutation's `agentAssignment` input (per the GitHub docs). */
const GRAPHQL_FEATURES_HEADER = { "GraphQL-Features": "coding_agent_model_selection" };

/** Registry id of the synthetic agent that holds the claim for one delegated issue. */
export const copilotAgentId = (issueNumber: number): string => `copilot-${issueNumber}`;

export const isCopilotLogin = (login: string | undefined): boolean =>
  login !== undefined && /^copilot(-swe-agent)?(\[bot\])?$/i.test(login);

// ---------------------------------------------------------------------------
// GraphQL
// ---------------------------------------------------------------------------

const PR_FIELDS = `
  number
  title
  url
  state
  merged
  isDraft
  headRefName
  author { login }
  files(first: 50) { nodes { path } }
`;

const AVAILABILITY_QUERY = `
  query($owner: String!, $repo: String!, $issueNumber: Int!) {
    repository(owner: $owner, name: $repo) {
      id
      issue(number: $issueNumber) {
        id
        number
        title
        state
        assignees(first: 20) { nodes { login } }
      }
      suggestedActors(capabilities: [CAN_BE_ASSIGNED], first: 100) {
        nodes {
          login
          __typename
          ... on Bot { id }
          ... on User { id }
        }
      }
    }
  }
`;

const STATUS_QUERY = `
  query($owner: String!, $repo: String!, $issueNumber: Int!) {
    repository(owner: $owner, name: $repo) {
      issue(number: $issueNumber) {
        id
        number
        title
        state
        assignees(first: 20) { nodes { login } }
        closedByPullRequestsReferences(first: 20, includeClosedPrs: true) {
          nodes { ${PR_FIELDS} }
        }
        timelineItems(last: 50, itemTypes: [CROSS_REFERENCED_EVENT]) {
          nodes {
            ... on CrossReferencedEvent {
              source { ... on PullRequest { ${PR_FIELDS} } }
            }
          }
        }
      }
    }
  }
`;

const ASSIGN_MUTATION = `
  mutation($assignableId: ID!, $assigneeIds: [ID!]!, $agentAssignment: AgentAssignmentInput) {
    addAssigneesToAssignable(input: {
      assignableId: $assignableId,
      assigneeIds: $assigneeIds,
      agentAssignment: $agentAssignment
    }) {
      assignable {
        ... on Issue { id assignees(first: 20) { nodes { login } } }
      }
    }
  }
`;

interface Actor {
  login: string;
  __typename?: string;
  id?: string;
}

interface IssueNode {
  id: string;
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  assignees: { nodes: Array<{ login: string }> };
}

interface PullRequestNode {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  merged: boolean;
  isDraft: boolean;
  headRefName: string;
  author: { login: string } | null;
  files?: { nodes: Array<{ path: string }> };
}

interface AvailabilityResponse {
  repository: {
    id: string;
    issue: IssueNode | null;
    suggestedActors: { nodes: Actor[] };
  } | null;
}

interface StatusResponse {
  repository: {
    issue:
      | (IssueNode & {
          closedByPullRequestsReferences?: { nodes: Array<PullRequestNode | null> };
          timelineItems?: { nodes: Array<{ source?: Partial<PullRequestNode> | null } | null> };
        })
      | null;
  } | null;
}

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

/** Where a delegated issue stands, from Copilot's side. */
export type CopilotPhase =
  | "not_delegated"
  /** Assigned to Copilot, no pull request yet. */
  | "assigned"
  /** A draft pull request is open: Copilot is still working. */
  | "working"
  /** The pull request is open and ready for review. */
  | "ready_for_review"
  | "merged"
  /** The pull request was closed without merging. */
  | "closed";

/** What `sync` would do (or did) to the task for the current phase. */
export type CopilotTransition = "submit_for_review" | "complete" | "release";

export interface CopilotPullRequest {
  number: number;
  title: string;
  url: string;
  state: "open" | "merged" | "closed";
  isDraft: boolean;
  branch: string;
}

export interface CopilotStatus {
  issueNumber: number;
  issueState: "open" | "closed";
  /** Synthetic agent that holds the issue's claim. */
  agentId: string;
  /** True while the pool holds a claim for this issue on behalf of Copilot. */
  claimed: boolean;
  /** True when the issue is assigned to the Copilot bot on GitHub. */
  assignedToCopilot: boolean;
  phase: CopilotPhase;
  pullRequest?: CopilotPullRequest;
  /** The change `sync` would make to the task now; absent when none is due. */
  pendingTransition?: CopilotTransition;
}

/**
 * COPILOT_DISABLED, COPILOT_UNAVAILABLE, ISSUE_NOT_FOUND, ISSUE_CLOSED, ASSIGN_FAILED, or the
 * code of a refused claim (e.g. CLAIM_CONFLICT, ISSUE_NOT_IN_PROJECT, BUDGET_EXHAUSTED).
 */
export type CopilotRefusalCode = string;

export interface CopilotFailure {
  target: string;
  reason: string;
}

export type CopilotSyncStep =
  "work_product_recorded" | "submitted_for_review" | "completed" | "released";

export interface CopilotSyncResult {
  status: CopilotStatus;
  applied: CopilotSyncStep[];
  failures: CopilotFailure[];
}

export type CopilotDelegateResult =
  | {
      ok: true;
      dryRun: boolean;
      issueNumber: number;
      agentId: string;
      /** True when this call assigned the issue; false for a dry run or a re-sync of a delegated issue. */
      assigned: boolean;
      alreadyDelegated: boolean;
      /** Present when the issue was already delegated: the result of syncing it. */
      sync?: CopilotSyncResult;
      message: string;
    }
  | {
      ok: false;
      code: CopilotRefusalCode;
      message: string;
      failures?: CopilotFailure[];
    };

export type CopilotStatusResult =
  { ok: true; status: CopilotStatus } | { ok: false; code: CopilotRefusalCode; message: string };

export type CopilotSyncOutcome =
  ({ ok: true } & CopilotSyncResult) | { ok: false; code: CopilotRefusalCode; message: string };

export interface CopilotDelegateOptions {
  /** Project whose board holds the issue; defaults to the server's `PROJECT_ID`, else the call fails `PROJECT_REQUIRED`. */
  projectId?: string;
  /** Branch Copilot branches from (default: the repository default branch). */
  baseRef?: string;
  /** Extra instructions handed to Copilot with the assignment. */
  customInstructions?: string;
  dryRun?: boolean;
}

export interface CopilotWorkerDeps {
  factory: Pick<GitHubRepositoryFactory, "graphql" | "getConfig">;
  store: Pick<AgentStore, "getAgent" | "createAgent" | "updateAgent" | "removeAgent">;
  checkout: Pick<
    TaskCheckoutService,
    "checkoutTask" | "releaseTask" | "submitForReview" | "completeTask" | "withdrawSubmission"
  >;
  workProducts: Pick<WorkProductService, "submitWorkProduct" | "listWorkProducts">;
  /** `COPILOT_AGENT_ENABLED`. */
  enabled: boolean;
  now?: () => Date;
}

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const DISABLED = {
  ok: false,
  code: "COPILOT_DISABLED",
  message:
    "The Copilot coding agent integration is off. Set COPILOT_AGENT_ENABLED=true to delegate issues to Copilot.",
} as const;

/** The pull request Copilot opened for the issue: its authored PRs, newest (highest number) wins. */
function pickCopilotPullRequest(
  issue: NonNullable<NonNullable<StatusResponse["repository"]>["issue"]>
): PullRequestNode | undefined {
  const candidates = new Map<number, PullRequestNode>();
  const consider = (pr: Partial<PullRequestNode> | null | undefined) => {
    if (!pr?.number || !pr.state || !isCopilotLogin(pr.author?.login)) return;
    candidates.set(pr.number, pr as PullRequestNode);
  };
  for (const pr of issue.closedByPullRequestsReferences?.nodes ?? []) consider(pr);
  for (const item of issue.timelineItems?.nodes ?? []) consider(item?.source);
  return [...candidates.values()].sort((a, b) => b.number - a.number)[0];
}

function toPullRequest(pr: PullRequestNode): CopilotPullRequest {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    state: pr.merged || pr.state === "MERGED" ? "merged" : pr.state === "OPEN" ? "open" : "closed",
    isDraft: pr.isDraft,
    branch: pr.headRefName,
  };
}

function phaseOf(pr: CopilotPullRequest | undefined, delegated: boolean): CopilotPhase {
  if (!pr) return delegated ? "assigned" : "not_delegated";
  if (pr.state === "merged") return "merged";
  if (pr.state === "closed") return "closed";
  return pr.isDraft ? "working" : "ready_for_review";
}

export class CopilotWorkerService {
  private readonly now: () => Date;

  constructor(private readonly deps: CopilotWorkerDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Hand an issue to Copilot. Re-calling it for an issue already delegated is a
   * sync: it records Copilot's PR and moves the task accordingly.
   *
   * Order matters: availability is checked first (nothing is written when
   * Copilot is not available), then the claim (a conflicting claim refuses
   * before anything is assigned), then the assignment. A failed assignment
   * rolls the claim back.
   */
  async delegate(
    issueNumber: number,
    options: CopilotDelegateOptions
  ): Promise<CopilotDelegateResult> {
    if (!this.deps.enabled) return DISABLED;
    const agentId = copilotAgentId(issueNumber);
    try {
      const existing = await this.deps.store.getAgent(agentId);
      if (existing?.currentTaskId === String(issueNumber)) {
        const synced = await this.sync(issueNumber);
        if (!synced.ok) return synced;
        return {
          ok: true,
          dryRun: false,
          issueNumber,
          agentId,
          assigned: false,
          alreadyDelegated: true,
          sync: synced,
          message: `Issue #${issueNumber} is already delegated to Copilot (${synced.status.phase}).`,
        };
      }

      const { owner, repo } = this.deps.factory.getConfig();
      const found = await this.deps.factory.graphql<AvailabilityResponse>(AVAILABILITY_QUERY, {
        issueNumber,
      });
      const repository = found.repository;
      const issue = repository?.issue;
      if (!repository || !issue) {
        return {
          ok: false,
          code: "ISSUE_NOT_FOUND",
          message: `Issue #${issueNumber} not found in ${owner}/${repo}.`,
        };
      }
      if (issue.state !== "OPEN") {
        return {
          ok: false,
          code: "ISSUE_CLOSED",
          message: `Issue #${issueNumber} is closed; Copilot only works on open issues.`,
        };
      }
      const actor = repository.suggestedActors.nodes.find(
        (node) => isCopilotLogin(node.login) && node.id
      );
      if (!actor?.id) {
        return {
          ok: false,
          code: "COPILOT_UNAVAILABLE",
          message:
            `The Copilot coding agent is not assignable in ${owner}/${repo}: "${COPILOT_ACTOR_LOGIN}" is not among the ` +
            `repository's suggested actors. It needs a Copilot plan with the coding agent enabled for the repository ` +
            `(organization policy) and a user token (PAT or OAuth/user-to-server) with repo access; installation tokens cannot assign it.`,
        };
      }

      if (options.dryRun) {
        return {
          ok: true,
          dryRun: true,
          issueNumber,
          agentId,
          assigned: false,
          alreadyDelegated: false,
          message:
            `Would claim #${issueNumber} for ${agentId}${options.projectId ? ` in project ${options.projectId}` : ""} ` +
            `and assign it to ${COPILOT_ACTOR_LOGIN}.`,
        };
      }

      // 1. Claim in the pool for the synthetic agent.
      const projectId = resolveProjectId(options.projectId);
      const created = await this.ensureAgent(agentId, issue);
      const claim = await this.deps.checkout.checkoutTask(agentId, {
        projectId,
        issueNumber,
      });
      if (!claim.success) {
        const leftover = created ? await this.removeAgent(agentId) : undefined;
        return {
          ok: false,
          code: claim.code ?? "CLAIM_REFUSED",
          message: `Not assigned to Copilot: ${claim.message}`,
          ...(leftover ? { failures: [leftover] } : {}),
        };
      }
      // Copilot never sends a heartbeat; without a beat the auto-reclaim sweep
      // ignores the claim instead of freeing it 30 minutes in.
      await this.deps.store.updateAgent(agentId, (fresh) => ({
        ...fresh,
        lastHeartbeat: undefined,
      }));

      // 2. Assign the issue to the bot.
      try {
        await this.deps.factory.graphql(ASSIGN_MUTATION, {
          assignableId: issue.id,
          assigneeIds: [actor.id],
          agentAssignment: {
            targetRepositoryId: repository.id,
            ...(options.baseRef ? { baseRef: options.baseRef } : {}),
            ...(options.customInstructions
              ? { customInstructions: options.customInstructions }
              : {}),
          },
          headers: GRAPHQL_FEATURES_HEADER,
        });
      } catch (error) {
        const failures: CopilotFailure[] = [
          { target: `assign #${issueNumber}`, reason: reasonOf(error) },
        ];
        const released = await this.deps.checkout
          .releaseTask(agentId, String(issueNumber), "Assigning the issue to Copilot failed")
          .catch((releaseError) => ({ success: false, message: reasonOf(releaseError) }));
        if (released.success) {
          const leftover = await this.removeAgent(agentId);
          if (leftover) failures.push(leftover);
        } else {
          failures.push({ target: `release claim of #${issueNumber}`, reason: released.message });
        }
        return {
          ok: false,
          code: "ASSIGN_FAILED",
          message:
            `Copilot was not assigned to #${issueNumber}: ${reasonOf(error)}. ` +
            (released.success
              ? "The claim was released."
              : `The claim could not be released; release_task ${agentId} / ${issueNumber} to free it.`),
          failures,
        };
      }

      return {
        ok: true,
        dryRun: false,
        issueNumber,
        agentId,
        assigned: true,
        alreadyDelegated: false,
        message: `Issue #${issueNumber} assigned to Copilot and claimed by ${agentId}.`,
      };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }

  /** Read-only: the linked PR and the task state it implies. */
  async status(issueNumber: number): Promise<CopilotStatusResult> {
    if (!this.deps.enabled) return DISABLED;
    try {
      const status = await this.readStatus(issueNumber);
      return status
        ? { ok: true, status }
        : {
            ok: false,
            code: "ISSUE_NOT_FOUND",
            message: `Issue #${issueNumber} not found in the configured repository.`,
          };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }

  /**
   * Record Copilot's PR as a work product and move the task: a ready PR goes to
   * the review queue, a merged PR completes the task, a PR closed unmerged
   * returns it to the pool. Every step reports its own failure; a failed
   * transition leaves the claim in place so the next sync retries it.
   */
  async sync(issueNumber: number): Promise<CopilotSyncOutcome> {
    if (!this.deps.enabled) return DISABLED;
    try {
      const status = await this.readStatus(issueNumber);
      if (!status) {
        return {
          ok: false,
          code: "ISSUE_NOT_FOUND",
          message: `Issue #${issueNumber} not found in the configured repository.`,
        };
      }
      const applied: CopilotSyncStep[] = [];
      const failures: CopilotFailure[] = [];
      const agentId = status.agentId;
      const taskId = String(issueNumber);
      const pr = status.pullRequest;

      if (!status.claimed || !pr) return { ok: true, status, applied, failures };

      // A PR closed without merging is no evidence (`PR_CLOSED`): nothing to record, the task goes back.
      if (pr.state !== "closed") {
        try {
          if (await this.recordWorkProduct(agentId, issueNumber, pr)) {
            applied.push("work_product_recorded");
          }
        } catch (error) {
          failures.push({ target: `work product for PR #${pr.number}`, reason: reasonOf(error) });
        }
      }

      switch (status.pendingTransition) {
        case "submit_for_review": {
          const result = await this.deps.checkout.submitForReview(
            agentId,
            taskId,
            `Copilot opened PR #${pr.number} (${pr.title}) and marked it ready for review: ${pr.url}`
          );
          if (result.success) applied.push("submitted_for_review");
          else
            failures.push({ target: `submit #${issueNumber} for review`, reason: result.message });
          break;
        }
        case "complete": {
          const result = await this.deps.checkout.completeTask(
            agentId,
            taskId,
            `Copilot's PR #${pr.number} (${pr.title}) was merged: ${pr.url}`,
            { prNumber: pr.number, autoCheckoutNext: false, reviewedByMerge: true }
          );
          if (result.success) {
            applied.push("completed");
            const leftover = await this.removeAgent(agentId);
            if (leftover) failures.push(leftover);
          } else {
            failures.push({ target: `complete #${issueNumber}`, reason: result.message });
          }
          break;
        }
        case "release": {
          // A submitted task is not released: the submission is taken back first. A reviewer who
          // holds it refuses that, and their verdict decides.
          if ((await this.deps.store.getAgent(agentId))?.status === "needs_review") {
            const withdrawn = await this.deps.checkout.withdrawSubmission(taskId, agentId);
            if (!withdrawn.success) {
              failures.push({
                target: `withdraw submission of #${issueNumber}`,
                reason: withdrawn.message,
              });
              break;
            }
            // A submission whose PR is already dead is withdrawn by releasing the task: the claim
            // is gone with it and there is nothing left for `releaseTask` to release.
            if ((await this.deps.store.getAgent(agentId))?.currentTaskId !== taskId) {
              applied.push("released");
              const leftover = await this.removeAgent(agentId);
              if (leftover) failures.push(leftover);
              break;
            }
          }
          const result = await this.deps.checkout.releaseTask(
            agentId,
            taskId,
            `Copilot's PR #${pr.number} was closed without merging`
          );
          if (result.success) {
            applied.push("released");
            const leftover = await this.removeAgent(agentId);
            if (leftover) failures.push(leftover);
          } else {
            failures.push({ target: `release #${issueNumber}`, reason: result.message });
          }
          break;
        }
        default:
          break;
      }

      const settled = applied.some((s) => s === "completed" || s === "released");
      return {
        ok: true,
        status: {
          ...status,
          claimed: !settled && status.claimed,
          ...(settled || applied.includes("submitted_for_review")
            ? { pendingTransition: undefined }
            : {}),
        },
        applied,
        failures,
      };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }

  // -------------------------------------------------------------------------

  private async readStatus(issueNumber: number): Promise<CopilotStatus | undefined> {
    const agentId = copilotAgentId(issueNumber);
    const [response, agent] = await Promise.all([
      this.deps.factory.graphql<StatusResponse>(STATUS_QUERY, { issueNumber }),
      this.deps.store.getAgent(agentId),
    ]);
    const issue = response.repository?.issue;
    if (!issue) return undefined;

    const claimed = agent?.currentTaskId === String(issueNumber);
    const assignedToCopilot = issue.assignees.nodes.some((a) => isCopilotLogin(a.login));
    const found = pickCopilotPullRequest(issue);
    const pullRequest = found ? toPullRequest(found) : undefined;
    const phase = phaseOf(pullRequest, claimed || assignedToCopilot);

    let pendingTransition: CopilotTransition | undefined;
    if (claimed) {
      if (phase === "ready_for_review" && agent?.status !== "needs_review") {
        pendingTransition = "submit_for_review";
      } else if (phase === "merged") pendingTransition = "complete";
      else if (phase === "closed") pendingTransition = "release";
    }

    return {
      issueNumber,
      issueState: issue.state === "OPEN" ? "open" : "closed",
      agentId,
      claimed,
      assignedToCopilot,
      phase,
      ...(pullRequest ? { pullRequest } : {}),
      ...(pendingTransition ? { pendingTransition } : {}),
    };
  }

  /** The synthetic agent for the issue; true when this call created it. */
  private async ensureAgent(agentId: string, issue: IssueNode): Promise<boolean> {
    if (await this.deps.store.getAgent(agentId)) return false;
    const agent: Agent = {
      id: agentId,
      name: `GitHub Copilot (#${issue.number})`,
      role: "engineer",
      runtime: "custom",
      capabilities: ["copilot-coding-agent"],
      status: "idle",
      registeredAt: this.now().toISOString(),
      metadata: { external: "copilot", issueNumber: issue.number },
    };
    await this.deps.store.createAgent(agent);
    return true;
  }

  /**
   * Remove the synthetic agent once its task is settled. A failed removal leaves a registry record
   * behind (`cleanup_registry` sweeps `copilot-*` agents whose issue is closed), so it is returned
   * as a failure for the result to show, never swallowed.
   */
  private async removeAgent(agentId: string): Promise<CopilotFailure | undefined> {
    try {
      await this.deps.store.removeAgent(agentId);
      return undefined;
    } catch (error) {
      return {
        target: `remove synthetic agent ${agentId}`,
        reason: `${reasonOf(error)} (agent_manage cleanup_registry removes it once its issue is closed)`,
      };
    }
  }

  /** Records the PR once per PR number; true when a new work product was written. */
  private async recordWorkProduct(
    agentId: string,
    issueNumber: number,
    pr: CopilotPullRequest
  ): Promise<boolean> {
    const id = `copilot-pr-${pr.number}`;
    const known = await this.deps.workProducts.listWorkProducts(issueNumber);
    if (known.some((p) => p.id === id)) return false;
    const product: WorkProduct = {
      id,
      agentId,
      taskId: String(issueNumber),
      branch: pr.branch,
      prNumber: pr.number,
      prUrl: pr.url,
      commitShas: [],
      filesChanged: [],
      summary: `Copilot coding agent PR #${pr.number}: ${pr.title}`,
      submittedAt: this.now().toISOString(),
    };
    const result = await this.deps.workProducts.submitWorkProduct(product);
    if (!result.success) throw new Error(result.message);
    return true;
  }
}
