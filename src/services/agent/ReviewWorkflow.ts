import type { Agent, TaskRefusalCode } from "../../domain/agent-orchestration-types";
import { ClaimLostError, type Refusal, selfReviewRefusal } from "../../domain/claim-state-machine";
import {
  TaskApprovedEvent,
  TaskRejectedEvent,
  TaskSubmittedForReviewEvent,
} from "../../domain/events";
import { domainEventBus } from "../../domain/events/DomainEventBus";
import { MissingAgentFieldError } from "../../infrastructure/agent/BoardGateway";
import type { IssueClaim } from "../../infrastructure/agent/IssueClaimStore";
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
        await this.ctx.endClaim({
          issueNumber,
          holders: [agentId],
          agentIds: [agentId],
          boardStatus: "review",
          mutateAgent: (fresh) =>
            fresh.currentTaskId === taskId
              ? { ...fresh, status: "needs_review", reviewSubmittedAt: submittedAt }
              : fresh,
        });
      } catch (error) {
        if (!(error instanceof ClaimLostError)) throw error;
        return this.ctx.claimLostRefusal(error, agentId, taskId, "nothing was submitted");
      }
      // Record a structured comment so reviewers/humans can see the submission
      await this.ctx.commentBestEffort(
        issueNumber,
        `## Agent Work Submitted for Review\n\n**Agent:** ${agent.name} (\`${agentId}\`)\n${summary ? `**Summary:** ${summary}\n` : ""}**Submitted at:** ${submittedAt}`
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
  async withdrawSubmission(taskId: string, agentId: string): Promise<Outcome> {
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

      let item: { id: string; projectId: string } | undefined;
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
          "work"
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
          issueNumber,
          true
        );
        if (refusal) return { success: false, ...refusal };
      }

      const config = this.factory.getConfig();
      try {
        await this.factory.getOctokit().rest.issues.update({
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
      const { holders, owners } = await this.verdictParties(taskId, reviewerId);
      try {
        projectId = (
          await this.ctx.endClaim({
            issueNumber,
            holders,
            agentIds: holders,
            boardStatus: "completed",
            mutateAgent: (fresh) => (fresh.currentTaskId === taskId ? withoutTask(fresh) : fresh),
          })
        ).projectId;
      } catch (error) {
        return {
          success: false,
          code: error instanceof ClaimLostError ? "CLAIM_LOST" : "CLAIM_CLEAR_FAILED",
          message:
            `Task ${taskId} NOT fully approved: issue #${issueNumber} is closed but its claim could not be ended (${reasonOf(error)}). ` +
            `Retry approve_task.`,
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
      const { holders, owners } = await this.verdictParties(taskId, reviewerId);
      try {
        projectId = (
          await this.ctx.endClaim({
            issueNumber,
            holders,
            agentIds: holders,
            boardStatus: "unclaimed",
            mutateAgent: (fresh) => {
              if (fresh.currentTaskId !== taskId) return fresh;
              const reserve = fresh.id !== reviewerId && fresh.status === "needs_review";
              return {
                ...withoutTask(fresh),
                ...(reserve ? { reworkReservation: { taskId, until: reservedUntil } } : {}),
              };
            },
          })
        ).projectId;
      } catch (error) {
        return {
          success: false,
          code: error instanceof ClaimLostError ? "CLAIM_LOST" : "CLAIM_CLEAR_FAILED",
          message:
            `Task ${taskId} NOT returned to the pool: its claim could not be ended (${reasonOf(error)}). ` +
            `Retry reject_task.`,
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
   * The agents a verdict touches: every agent whose record points at the task (`owners`, the
   * ones the verdict releases) plus the reviewer, who may hold a reviewer claim (`holders`).
   */
  private async verdictParties(
    taskId: string,
    reviewerId: string
  ): Promise<{ holders: string[]; owners: string[] }> {
    const agents = await this.agentStore.listAgents();
    const owners = agents.filter((a) => a.currentTaskId === taskId).map((a) => a.id);
    return { holders: [...new Set([reviewerId, ...owners])], owners };
  }

  /**
   * Why a task cannot be submitted (or, at verdict time, approved) when the policy requires a
   * linked PR, or `undefined` when it can: one of `authorIds` (the submitter and its subagents)
   * must have recorded a work product that names a PR existing and closing the issue. At
   * `verdict` time the PR must also not have been closed without merging.
   */
  private async checkLinkedWorkProduct(
    authorIds: readonly string[],
    taskId: string,
    issueNumber: number,
    verdict = false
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
    const link = await checkPrLinksIssue(this.factory, issueNumber, newest.prNumber, { verdict });
    return link.ok ? undefined : { code: link.code, message: link.message };
  }

  /**
   * Why `reviewer` cannot give a verdict on `taskId`, or the submitters when it can. The task must
   * be awaiting review in the REGISTRY (a submitter's record is `needs_review` on it): the board
   * status `review` alone is never accepted. The reviewer must not be a submitter, an ancestor or
   * a descendant of one, and (with `workLoop.reviewerRoleRequired`) must have the reviewer role.
   */
  private async checkReviewable(
    reviewer: Agent,
    taskId: string
  ): Promise<{ refusal: Refusal } | { submitterIds: string[] }> {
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
    return self ? { refusal: self } : { submitterIds };
  }
}
