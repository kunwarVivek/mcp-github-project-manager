import type { Agent, TaskRefusalCode } from "../../domain/agent-orchestration-types";
import { ClaimLostError, type Refusal, selfReviewRefusal } from "../../domain/claim-state-machine";
import {
  TaskApprovedEvent,
  TaskRejectedEvent,
  TaskSubmittedForReviewEvent,
} from "../../domain/events";
import { domainEventBus } from "../../domain/events/DomainEventBus";
import { SUBMISSION_MARKER } from "../../domain/insights/delivery";
import { AgentNotFoundError } from "../../infrastructure/agent/AgentStore";
import { MissingAgentFieldError } from "../../infrastructure/agent/BoardGateway";
import type { Refuse } from "../../infrastructure/agent/ClaimTransitions";
import type { IssueClaim } from "../../infrastructure/agent/IssueClaimStore";
import { RegistryContentionError } from "../../infrastructure/agent/WriteConflict";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import { mapErrorToMCPError } from "../utils/ErrorMapper";
import { AgentFieldProvisioningError } from "./AgentFieldProvisioner";
import { type ClaimContext, reasonOf, withoutTask } from "./ClaimContext";
import { checkPrLinksIssue } from "./PrLinkage";
import { invalidTaskId, parseTaskId } from "./task-id";

/** How long a rejected task is held for its author before the pool offers it to anyone. */
export const REWORK_RESERVATION_MINUTES = 30;

/**
 * The newest rejection feedback recorded on a task's own issue, if any. Comments are read
 * oldest-to-newest across every page and the last match wins, so feedback is never lost
 * behind a first page of old comments.
 */
export async function readReworkFeedback(
  factory: GitHubRepositoryFactory,
  issueNumber: number
): Promise<{ body: string; rejectedAt: string } | undefined> {
  const config = factory.getConfig();
  const octokit = factory.getOctokit();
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

/** Registry refusal of a withdrawal that found its submission decided (a verdict landed first). */
const SUBMISSION_GONE: Refusal = {
  code: "NOT_IN_REVIEW",
  message: "no longer awaiting review: a verdict was recorded first",
};

type Outcome<Extra = object> = {
  success: boolean;
  code?: TaskRefusalCode;
  message: string;
} & Extra;

/**
 * The review handoff: submit, withdraw, approve, reject.
 *
 * A task is in review when the registry says so: its submitter's record is `needs_review` on
 * that task. The board status `review` is only the projection; it alone is never accepted as
 * a review record (AG-07). A verdict needs a reviewer outside the submitter's subagent tree.
 * Submit, approve and reject each end the claim through {@link ClaimContext.endClaim}: board
 * first, then ONE atomic registry commit for the claim and every agent record it changes.
 */
export class ReviewWorkflow {
  constructor(private readonly ctx: ClaimContext) {}

  private get agentStore() {
    return this.ctx.agentStore;
  }
  private get factory() {
    return this.ctx.factory;
  }

  /**
   * Submit a task for review. The issue's agent_status is moved to `review` and the submitting
   * agent enters `needs_review`. When the policy requires a linked PR, the agent's newest work
   * product must name a PR that exists and closes the issue.
   */
  async submitForReview(agentId: string, taskId: string, summary?: string): Promise<Outcome> {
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
      // A retry of a submission that already landed (the reply was lost, or a reviewer has
      // claimed the task since): the registry already says so, nothing is written. Going on
      // would fail on the reviewer's claim and could strand the submission.
      if (agent.status === "needs_review") {
        return {
          success: true,
          message: `Task ${taskId} is already submitted for review by ${agentId}${
            agent.reviewSubmittedAt ? ` (since ${agent.reviewSubmittedAt})` : ""
          }; nothing changed`,
        };
      }

      if ((await this.ctx.opsPolicy.get()).workLoop.requireLinkedPr) {
        const children = await this.agentStore.getChildren(agentId);
        const refusal = await this.checkLinkedWorkProduct(
          [agentId, ...children.map((c) => c.id)],
          taskId,
          issueNumber
        );
        if (refusal) return { success: false, ...refusal };
      }

      const submittedAt = new Date().toISOString();
      try {
        // Guarded: the registry decides first, on the fresh record. A release or reclaim that
        // landed since the read above moved the pointer; then nothing is submitted and the board
        // is not touched. Not refused on `needs_review`: a replay finds the submission's own write.
        const end = await this.ctx.endClaim({
          issueNumber,
          holders: [agentId],
          agentIds: [agentId],
          boardStatus: "review",
          mutateAgent: (fresh) =>
            fresh.currentTaskId === taskId
              ? {
                  ...fresh,
                  status: "needs_review",
                  reviewSubmittedAt: submittedAt,
                  // The hand-over is a sign of life: the silence of a submitter is measured from it.
                  lastHeartbeat: submittedAt,
                }
              : undefined,
          guarded: {
            undo: async ({ claim }) => {
              const restore = (fresh: Agent): Agent | Refuse =>
                fresh.currentTaskId === taskId
                  ? {
                      ...fresh,
                      status: agent.status,
                      reviewSubmittedAt: agent.reviewSubmittedAt,
                      lastHeartbeat: agent.lastHeartbeat,
                    }
                  : {
                      refuse: {
                        code: "TASK_ALREADY_HELD",
                        message: `${fresh.id} no longer holds ${taskId}`,
                      },
                    };
              if (claim) await this.agentStore.acquireIssueClaimWithAgent(claim, restore);
              // The end dropped no claim (a replay found it already gone): the submission's own
              // record is still put back, or the agent would stay `needs_review` on a task whose
              // board clear failed.
              else
                await this.agentStore.updateAgent(agentId, (fresh) => {
                  const restored = restore(fresh);
                  return "refuse" in restored ? fresh : restored;
                });
            },
          },
        });
        if (!end.ended) {
          return {
            success: false,
            code: "NOT_TASK_OWNER",
            message: `Agent ${agentId} no longer holds task ${taskId}: nothing was submitted`,
          };
        }
      } catch (error) {
        if (error instanceof RegistryContentionError) {
          return {
            success: false,
            code: "CLAIM_CONFLICT",
            message: `${error.message} Nothing was submitted.`,
          };
        }
        if (error instanceof AgentNotFoundError) {
          return { success: false, code: "AGENT_NOT_FOUND", message: error.message };
        }
        if (!(error instanceof ClaimLostError)) throw error;
        return this.ctx.claimLostRefusal(error, agentId, taskId, "nothing was submitted");
      }
      // Record a structured comment so reviewers/humans can see the submission
      await this.ctx.commentBestEffort(
        issueNumber,
        `${SUBMISSION_MARKER}\n\n**Agent:** ${agent.name} (\`${agentId}\`)\n${summary ? `**Summary:** ${summary}\n` : ""}**Submitted at:** ${submittedAt}`
      );

      domainEventBus.publish(TaskSubmittedForReviewEvent.create({ agentId, issueNumber, summary }));

      return { success: true, message: `Task ${taskId} submitted for review by ${agentId}` };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }

  /**
   * Take a submission back: a task awaiting review returns to `in_progress`, held by the same
   * agent, claim restored. Only the agent that submitted it can; once a reviewer has claimed it
   * or a verdict has landed, it is refused. The registry (claim and the agent's status) changes
   * in one commit; if the board write then fails, the registry is put back.
   */
  async withdrawSubmission(
    taskId: string,
    agentId: string
  ): Promise<Outcome<{ warnings?: string[] }>> {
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
          message: `Agent ${agentId} does not hold task ${taskId}: only the agent that submitted it can withdraw the submission`,
        };
      }
      if (agent.status !== "needs_review") {
        return {
          success: false,
          code: "NOT_IN_REVIEW",
          message: `Task ${taskId} is not awaiting review (agent status: ${agent.status}); there is no submission to withdraw`,
        };
      }

      // A submission that can never be reviewed (the issue is closed, or no board carries it) is
      // ended in the registry: there is nothing to restore a claim on and no review to wait for.
      const state = await this.ctx.submissionState(issueNumber);
      if (!state.onBoard || state.closed) {
        if (!(await this.ctx.endDeadSubmission(agentId, taskId))) {
          return {
            success: false,
            code: SUBMISSION_GONE.code,
            message: `Task ${taskId} is ${SUBMISSION_GONE.message}`,
          };
        }
        const reason = state.closed
          ? `issue #${issueNumber} is closed`
          : `issue #${issueNumber} is on no project board`;
        const warnings = [
          `Nothing was restored on the board: ${reason}. The submission was ended and ${agentId} holds no task.`,
        ];
        await this.ctx.commentBestEffort(
          issueNumber,
          `## Agent Submission Ended\n\n**Agent:** ${agent.name} (\`${agentId}\`)\n**Reason:** ${reason}; the submission can no longer be reviewed.\n**Ended at:** ${new Date().toISOString()}`,
          warnings
        );
        return {
          success: true,
          message: `Submission of task ${taskId} ended: ${reason}. ${agentId} holds no task`,
          warnings,
        };
      }

      let item: { id: string; projectId: string; startedAt?: string } | undefined;
      try {
        item = (await this.ctx.resolveClaimItem(issueNumber, [agentId])).item;
      } catch (error) {
        if (!(error instanceof ClaimLostError)) throw error;
        return {
          success: false,
          code: "CLAIM_HELD",
          message: `Task ${taskId} is held by ${error.holder} (a reviewer has taken it): the submission can no longer be withdrawn`,
        };
      }
      if (!item) {
        return {
          success: false,
          code: "ISSUE_NOT_IN_PROJECT",
          message: `Issue #${issueNumber} has no project item: nothing to restore the claim on`,
        };
      }

      const claimedAt = new Date().toISOString();
      const claim: IssueClaim = {
        issueNumber,
        agentId,
        claimedAt,
        kind: "work",
        projectId: item.projectId,
        itemId: item.id,
      };
      const acquisition = await this.agentStore.acquireIssueClaimWithAgent(claim, (fresh) =>
        // A verdict between the read above and this commit released the agent: nothing is written.
        fresh.currentTaskId !== taskId || fresh.status !== "needs_review"
          ? { refuse: SUBMISSION_GONE }
          : { ...fresh, status: "working", lastHeartbeat: claimedAt, reviewSubmittedAt: undefined }
      );
      if ("refused" in acquisition) {
        return {
          success: false,
          code: "NOT_IN_REVIEW",
          message: `Task ${taskId} is no longer awaiting review: a verdict was recorded first`,
        };
      }
      if (!acquisition.acquired) {
        return {
          success: false,
          code: "CLAIM_HELD",
          message: `Task ${taskId} is held by ${acquisition.holder.agentId}: the submission can no longer be withdrawn`,
        };
      }

      try {
        await this.ctx.projectClaim(
          { id: item.id, project: { id: item.projectId } },
          issueNumber,
          agentId,
          claimedAt,
          "work",
          item.startedAt
        );
      } catch (error) {
        // Put the registry back: still submitted, claim dropped, in one commit.
        await this.agentStore
          .releaseIssueClaimWithAgent(issueNumber, [agentId], [agentId], (fresh) => ({
            ...fresh,
            status: "needs_review",
            reviewSubmittedAt: agent.reviewSubmittedAt,
          }))
          .catch((rollback) =>
            this.ctx.logger.warn(`Could not roll back the withdrawal of #${issueNumber}`, rollback)
          );
        if (
          error instanceof MissingAgentFieldError ||
          error instanceof AgentFieldProvisioningError
        ) {
          return { success: false, code: "PROJECT_FIELDS_MISSING", message: error.message };
        }
        throw error;
      }

      await this.ctx.commentBestEffort(
        issueNumber,
        `## Agent Submission Withdrawn\n\n**Agent:** ${agent.name} (\`${agentId}\`)\n**Withdrawn at:** ${claimedAt}\n\nThe task is back in progress with its author.`
      );
      return {
        success: true,
        message: `Submission of task ${taskId} withdrawn: ${agentId} holds it again`,
      };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }

  /**
   * Approve a reviewed task: completes it. The task must be awaiting review in the registry,
   * the reviewer must be outside the submitter's subagent tree, and (when the policy requires a
   * linked PR) the PR must still close the issue and not be closed unmerged. A verdict is
   * recorded once: a second approve/reject finds the task no longer in review. Success means the
   * issue is closed and the claim ended; on failure nothing is released and the call can be retried.
   */
  async approveTask(
    reviewerId: string,
    taskId: string,
    summary?: string
  ): Promise<
    Outcome<{
      /** Agents that held the task and were released by the verdict (the submitter). */
      releasedAgentIds?: string[];
      warnings?: string[];
      /** The project the approved task was on: the board to take the next review from. */
      projectId?: string;
    }>
  > {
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

      const reviewable = await this.checkReviewable(reviewer, taskId);
      if ("refusal" in reviewable) return { success: false, ...reviewable.refusal };

      // The PR is evidence at verdict time too: it may have been closed or unlinked since the submission.
      if ((await this.ctx.opsPolicy.get()).workLoop.requireLinkedPr) {
        const refusal = await this.checkLinkedWorkProduct(
          reviewable.submitterIds,
          taskId,
          issueNumber
        );
        if (refusal) return { success: false, ...refusal };
      }

      const config = this.factory.getConfig();
      // The verdict is won in the registry FIRST (the submitter must still be `needs_review` on
      // this task, decided on the fresh records inside the atomic commit), only then is the issue
      // closed and the board cleared. A concurrent approve/reject therefore loses before it
      // touches GitHub. If the close or the board clear fails after the win, the submission is
      // restored (`restoreSubmission`) so the verdict can be retried: nothing is stranded.
      let projectId: string | undefined;
      let closeError: unknown;
      const { holders, owners, snapshots } = verdictParties(reviewable.agents, taskId, reviewerId);
      try {
        const end = await this.ctx.endClaim({
          issueNumber,
          holders,
          agentIds: holders,
          boardStatus: "completed",
          mutateAgent: verdictGuard(taskId, reviewable.submitterIds, withoutTask),
          guarded: {
            afterCommit: async () => {
              try {
                await this.factory.getOctokit().rest.issues.update({
                  owner: config.owner,
                  repo: config.repo,
                  issue_number: issueNumber,
                  state: "closed",
                });
              } catch (error) {
                closeError = error;
                throw error;
              }
            },
            undo: (dropped) => this.restoreSubmission(snapshots, reviewerId, dropped),
          },
        });
        if (!end.ended) return { success: false, ...verdictLost(taskId) };
        projectId = end.projectId;
      } catch (error) {
        if (closeError !== undefined) {
          return {
            success: false,
            code: "CLOSE_FAILED",
            message:
              `Task ${taskId} NOT approved: issue #${issueNumber} could not be closed (${reasonOf(closeError)}). ` +
              `The submission was put back in review; retry approve_task.`,
          };
        }
        return {
          success: false,
          code: error instanceof ClaimLostError ? "CLAIM_LOST" : "CLAIM_CLEAR_FAILED",
          message:
            `Task ${taskId} NOT approved: its claim could not be ended (${reasonOf(error)}). ` +
            `The submission was put back in review; retry approve_task.`,
        };
      }

      const warnings: string[] = [];
      await this.ctx.commentBestEffort(
        issueNumber,
        `## Agent Work Approved\n\n**Reviewer:** ${reviewer.name} (\`${reviewerId}\`)\n${summary ? `**Note:** ${summary}\n` : ""}**Approved at:** ${new Date().toISOString()}`,
        warnings
      );

      domainEventBus.publish(TaskApprovedEvent.create({ issueNumber, reviewerId, summary }));

      return {
        success: true,
        message: `Task ${taskId} approved by ${reviewerId}`,
        projectId,
        releasedAgentIds: owners,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }

  /**
   * Reject a reviewed task: returns it to the unclaimed pool and records the reviewer's feedback
   * on the issue. The feedback comment is the only place the next claimant reads it, so a failed
   * comment fails the rejection (nothing is released); feedback is therefore required. The task
   * is held for its author for {@link REWORK_RESERVATION_MINUTES} minutes. Same review-state and
   * author rules as approve.
   */
  async rejectTask(
    reviewerId: string,
    taskId: string,
    feedback: string
  ): Promise<
    Outcome<{
      /** Agents that held the task and were released by the verdict (the submitter). */
      releasedAgentIds?: string[];
      /** Until when the task is held for them: the pool offers it to nobody else. */
      reservedUntil?: string;
      /** The project the rejected task is on: the board its rework is claimed from. */
      projectId?: string;
    }>
  > {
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

      const reviewable = await this.checkReviewable(reviewer, taskId);
      if ("refusal" in reviewable) return { success: false, ...reviewable.refusal };

      const config = this.factory.getConfig();
      try {
        await this.factory.getOctokit().rest.issues.createComment({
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

      // The task is held for its author: the rework goes back to the agent that has the context.
      const reservedUntil = new Date(
        Date.now() + REWORK_RESERVATION_MINUTES * 60_000
      ).toISOString();
      let projectId: string | undefined;
      const { holders, owners, snapshots } = verdictParties(reviewable.agents, taskId, reviewerId);
      try {
        // Registry first, guarded: a rival verdict that already landed is refused before this one
        // rewrites the board item the rival just set.
        const end = await this.ctx.endClaim({
          issueNumber,
          holders,
          agentIds: holders,
          boardStatus: "unclaimed",
          mutateAgent: verdictGuard(taskId, reviewable.submitterIds, (fresh) => {
            const reserve = fresh.id !== reviewerId && fresh.status === "needs_review";
            return {
              ...withoutTask(fresh),
              ...(reserve ? { reworkReservation: { taskId, until: reservedUntil } } : {}),
            };
          }),
          guarded: { undo: (dropped) => this.restoreSubmission(snapshots, reviewerId, dropped) },
        });
        if (!end.ended) return { success: false, ...verdictLost(taskId) };
        projectId = end.projectId;
      } catch (error) {
        return {
          success: false,
          code: error instanceof ClaimLostError ? "CLAIM_LOST" : "CLAIM_CLEAR_FAILED",
          message:
            `Task ${taskId} NOT returned to the pool: its claim could not be ended (${reasonOf(error)}). ` +
            `The submission was put back in review; retry reject_task.`,
        };
      }

      domainEventBus.publish(TaskRejectedEvent.create({ issueNumber, reviewerId, feedback }));

      return {
        success: true,
        message: `Task ${taskId} rejected by ${reviewerId} and returned to pool`,
        projectId,
        releasedAgentIds: owners,
        reservedUntil,
      };
    } catch (error) {
      throw mapErrorToMCPError(error);
    }
  }

  /**
   * Put the submission back after a verdict that won the registry could not finish (the issue
   * would not close, the board would not clear): every released agent that still has no task
   * points at the task again with the status it had, so the task is `needs_review` once more and
   * the verdict can be retried. The reviewer's own record is left released (its review claim was
   * dropped with the verdict) and its board claim, if it had one, is returned to the queue.
   */
  private async restoreSubmission(
    snapshots: readonly Agent[],
    reviewerId: string,
    dropped: { claim?: IssueClaim; item?: { id: string; projectId: string } }
  ): Promise<void> {
    await Promise.all(
      snapshots
        .filter((s) => s.id !== reviewerId)
        .map((s) =>
          this.agentStore
            .updateAgent(s.id, (fresh) =>
              fresh.currentTaskId === undefined
                ? {
                    ...fresh,
                    currentTaskId: s.currentTaskId,
                    currentTaskTitle: s.currentTaskTitle,
                    status: s.status,
                    reviewSubmittedAt: s.reviewSubmittedAt,
                    reworkReservation: s.reworkReservation,
                  }
                : fresh
            )
            .catch((error) => {
              if (!(error instanceof AgentNotFoundError)) throw error;
            })
        )
    );
    if (dropped.claim && dropped.item) {
      await this.ctx.board.clearClaim(dropped.item.projectId, dropped.item.id, "review");
    }
  }

  /**
   * Why a task cannot be submitted (or, at verdict time, approved) when the policy requires a
   * linked PR, or `undefined` when it can: one of `authorIds` (the submitter and its subagents)
   * must have recorded a work product that names a PR existing, closing the issue and not
   * closed without merging.
   */
  private async checkLinkedWorkProduct(
    authorIds: readonly string[],
    taskId: string,
    issueNumber: number
  ): Promise<Refusal | undefined> {
    const authors = new Set(authorIds);
    const newest = (await this.ctx.workProducts.listForIssue(issueNumber))
      .filter((p) => authors.has(p.agentId))
      .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))[0];
    if (newest?.prNumber === undefined) {
      return {
        code: "PR_REQUIRED",
        message:
          `Task ${taskId} cannot go to review without a linked pull request: open a PR that closes #${issueNumber}, ` +
          `record it with agent_work submit_work_product (prNumber), then submit again.`,
      };
    }
    const link = await checkPrLinksIssue(this.factory, issueNumber, newest.prNumber);
    return link.ok ? undefined : { code: link.code, message: link.message };
  }

  /**
   * Why `reviewer` cannot give a verdict on `taskId`, or the submitters when it can. The task must
   * be awaiting review in the REGISTRY (a submitter's record is `needs_review` on it): the board
   * status `review` alone is never accepted. The reviewer must not be a submitter, an ancestor or
   * a descendant of one, and (with `workLoop.reviewerRoleRequired`) must have the reviewer role.
   * `agents` is the registry as read for the check; the verdict is guarded again on fresh records.
   */
  private async checkReviewable(
    reviewer: Agent,
    taskId: string
  ): Promise<{ refusal: Refusal } | { submitterIds: string[]; agents: Agent[] }> {
    const roleGate = (await this.ctx.opsPolicy.get()).workLoop.reviewerRoleRequired;
    if (roleGate && reviewer.role !== "reviewer") {
      return {
        refusal: {
          code: "NOT_A_REVIEWER",
          message:
            `The team policy reserves approve/reject for agents with the reviewer role; ` +
            `${reviewer.id} is a ${reviewer.role}. Register a reviewer agent to give the verdict.`,
        },
      };
    }
    const agents = await this.agentStore.listAgents();
    const submitterIds = agents
      .filter((a) => a.currentTaskId === taskId && a.status === "needs_review")
      .map((a) => a.id);
    if (submitterIds.length === 0) {
      return {
        refusal: {
          code: "NOT_IN_REVIEW",
          message:
            `Task ${taskId} is not awaiting review: no agent has it submitted with submit_for_review. ` +
            `It was never submitted, or a verdict has already been recorded.`,
        },
      };
    }
    const self = selfReviewRefusal(reviewer.id, submitterIds, agents, taskId);
    return self ? { refusal: self } : { submitterIds, agents };
  }
}

/** The agents a verdict touches: those pointing at the task (`owners`, released; `snapshots` their records) plus the reviewer, who may hold a review claim (`holders`). */
function verdictParties(
  agents: readonly Agent[],
  taskId: string,
  reviewerId: string
): { holders: string[]; owners: string[]; snapshots: Agent[] } {
  const snapshots = agents.filter((a) => a.currentTaskId === taskId);
  const owners = snapshots.map((a) => a.id);
  return { holders: [...new Set([reviewerId, ...owners])], owners, snapshots };
}

/**
 * The agent mutator of a verdict: the submitters must STILL be `needs_review` on this task on the
 * fresh record, else the whole end is refused (a rival verdict or a withdrawal got there first).
 */
function verdictGuard(
  taskId: string,
  submitterIds: readonly string[],
  apply: (fresh: Agent) => Agent
): (fresh: Agent) => Agent | undefined {
  return (fresh) => {
    if (
      submitterIds.includes(fresh.id) &&
      !(fresh.currentTaskId === taskId && fresh.status === "needs_review")
    ) {
      return undefined;
    }
    return fresh.currentTaskId === taskId ? apply(fresh) : fresh;
  };
}

/** The refusal of a verdict that found the submission decided or withdrawn. */
function verdictLost(taskId: string): { code: TaskRefusalCode; message: string } {
  return {
    code: "NOT_IN_REVIEW",
    message:
      `Task ${taskId} is no longer awaiting review: a verdict was recorded (or the submission withdrawn) first. ` +
      `Nothing was changed.`,
  };
}
