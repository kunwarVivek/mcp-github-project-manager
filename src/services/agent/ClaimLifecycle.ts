import {
  AGENT_FIELDS,
  AGENT_REGISTRY_BRANCH,
  type Agent,
  type AgentHeartbeat,
  DEFAULT_HEARTBEAT_TIMEOUT_MINUTES,
  type TaskCheckoutResult,
  type TaskRefusalCode,
} from "../../domain/agent-orchestration-types";
import {
  ClaimLostError,
  canTransition,
  checkoutRefusal,
  claimStateOf,
  isOrphanClaim,
} from "../../domain/claim-state-machine";
import {
  AgentHeartbeatEvent,
  TaskCheckedOutEvent,
  TaskCompletedEvent,
  TaskReleasedEvent,
} from "../../domain/events";
import { domainEventBus } from "../../domain/events/DomainEventBus";
import { COMPLETION_MARKER } from "../../domain/insights/delivery";
import { staleMinutesFor } from "../../domain/policy";
import { countOf } from "../../domain/text";
import { AgentNotFoundError } from "../../infrastructure/agent/AgentStore";
import { MissingAgentFieldError } from "../../infrastructure/agent/BoardGateway";
import type { AtomicAcquisition } from "../../infrastructure/agent/ClaimTransitions";
import type { IssueClaim } from "../../infrastructure/agent/IssueClaimStore";
import { ClaimNotHeldError } from "../../infrastructure/agent/ItemHeartbeatStore";
import { RegistryContentionError } from "../../infrastructure/agent/WriteConflict";
import { defaultProjectId, resolveProjectId } from "../project/default-project";
import { mapErrorToMCPError } from "../utils/ErrorMapper";
import { AgentFieldProvisioningError } from "./AgentFieldProvisioner";
import { claimantChain } from "./AgentHeartbeatResolver";
import { ageMs, type ClaimContext, reasonOf, withoutTask } from "./ClaimContext";
import {
  type CheckoutOptions,
  type CheckoutRequest,
  type ClaimPool,
  type IssueWithProject,
  MAX_OTHER_BOARD_CHECKS,
  startedAtOf,
  tasksBarredFromReview,
  tasksReservedForOthers,
} from "./ClaimPool";
import { PROCESS_INSTANCE_ID } from "./ProcessInstance";
import { invalidTaskId, parseTaskId } from "./task-id";

/**
 * Registry liveness beats of an agent whose beat the registry judges (submitter awaiting review,
 * owner of a rework hold) per stale limit: a live agent is refreshed at least this often.
 */
const REGISTRY_BEATS_PER_LIMIT = 3;

/** The newest rejection feedback recorded on a task's own issue, if any. */
export type ReworkFeedbackReader = (
  issueNumber: number
) => Promise<{ body: string; rejectedAt: string } | undefined>;

/**
 * The life of a claim as the worker lives it: checkout, heartbeat, release, complete.
 *
 * Every end of a claim goes through {@link ClaimContext.endClaim}: the board item first
 * (idempotent), then ONE atomic registry commit for the claim and the agent pointer. A
 * checkout is ONE atomic commit too, and decides its guards (a task already held, a budget
 * spent since the gate) on the agent's FRESH record inside it.
 */
export class ClaimLifecycle {
  constructor(
    private readonly ctx: ClaimContext,
    private readonly pool: ClaimPool,
    private readonly reworkFeedback: ReworkFeedbackReader
  ) {}

  private get agentStore() {
    return this.ctx.agentStore;
  }
  private get budgetService() {
    return this.ctx.budgetService;
  }
  private get heartbeats() {
    return this.ctx.heartbeats;
  }
  private get fieldProvisioner() {
    return this.ctx.fieldProvisioner;
  }
  private get logger() {
    return this.ctx.logger;
  }
  private get factory() {
    return this.ctx.factory;
  }

  /**
   * Find the highest-priority unclaimed issue, atomically claim it, and
   * return enriched context for the agent.
   */
  async checkoutTask(agentId: string, request: CheckoutRequest): Promise<TaskCheckoutResult> {
    try {
      // Unpaid-debit settlement needs no registry read first: start both together.
      // A refusal below must not leave its rejection unhandled; whatever it
      // raises is re-thrown where awaited.
      const settlementRead = this.budgetService.settleUnpaidDebits(agentId);
      settlementRead.catch(() => undefined);

      // The team policy is a cached read that only the unassigned pool below needs: it too starts now.
      const policyRead = this.ctx.opsPolicy.get();
      policyRead.catch(() => undefined);

      // The pool is the longest read of a checkout and does not depend on the registry: it starts
      // now, beside the registry reads. A refusal below (unknown agent, held task, budget) drops
      // it unread, which costs one GraphQL query that a refused call used to save.
      const config = this.factory.getConfig();
      const requestedProject = request.projectId || defaultProjectId();
      const poolRead = requestedProject
        ? this.pool.readClaimPool(config.owner, config.repo, {
            ...request,
            projectId: requestedProject,
          })
        : undefined;
      poolRead?.catch(() => undefined);

      const [registry, issueClaims] = await Promise.all([
        this.agentStore.listAgents(),
        this.agentStore.listIssueClaims(),
      ]);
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
        // A crash between the registry commit and the board projection left a claim the board
        // does not show: the caller's retry restores the projection instead of being refused.
        const heal =
          heldNumber === undefined
            ? undefined
            : await this.restoreHeldProjection(agent, heldNumber, issueClaims);
        if (heal) return heal;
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

      // The project is resolved only now: who the caller is (AGENT_NOT_FOUND, SUBAGENT_CANNOT_CHECKOUT,
      // TASK_ALREADY_HELD) is answered first, so a server of another repository, which has no
      // such agent, says so instead of asking for a project.
      const options: CheckoutOptions = {
        ...request,
        projectId: resolveProjectId(request.projectId),
      };
      const pool = await (poolRead ?? this.pool.readClaimPool(config.owner, config.repo, options));
      if (pool.error) return { success: false, code: "VIEW_UNUSABLE", message: pool.error };
      const viewOrder = pool.viewOrder;

      // An issue with a LIVE claim in the registry is not offered, whatever the board says: the
      // board is only its projection and may lag (AG-01). A claim whose holder no longer holds
      // it is an orphan: it does not hide the issue (the claim below takes it over), and the
      // reaper's sweep clears it.
      const holders = new Map(registry.map((a) => [a.id, a]));
      const live = new Set(
        issueClaims
          .filter((c) => c.agentId !== agentId && !isOrphanClaim(c, holders.get(c.agentId)))
          .map((c) => c.issueNumber)
      );

      // What the pool read leaves for this caller. A rejected task is held for its author while
      // the window lasts: the pool does not offer it to anyone else (a direct assignment is
      // exempt).
      // Board `review` alone is not a submission: the review queue offers only issues a
      // `needs_review` agent record submitted.
      const submitted = options.reviewQueue
        ? new Set(
            registry
              .filter((a) => a.status === "needs_review" && a.currentTaskId !== undefined)
              .map((a) => parseTaskId(a.currentTaskId as string))
          )
        : undefined;
      const offered = async (read: IssueWithProject[]): Promise<IssueWithProject[]> => {
        let kept = submitted ? read.filter((i) => submitted.has(i.number)) : read;
        if (!options.issueNumber) {
          const held = tasksReservedForOthers(registry, agentId, (await policyRead).stale);
          if (held.size > 0) kept = kept.filter((i) => !held.has(i.number));
          // The review queue offers only what the caller may give a verdict on: the oldest item
          // it submitted (or its own subagent tree did) must not hide the ones behind it.
          if (options.reviewQueue) {
            const barred = tasksBarredFromReview(registry, agentId);
            if (barred.size > 0) kept = kept.filter((i) => !barred.has(i.number));
          }
        }
        return live.size > 0 ? kept.filter((i) => !live.has(i.number)) : kept;
      };
      let issues = await offered(pool.issues);

      // PM direct assignment: if issueNumber is specified, claim that exact issue
      let candidate: { issue: IssueWithProject; rationale?: string } | null;
      if (options?.issueNumber) {
        const target = issues.find((i) => i.number === options.issueNumber);
        if (!target) {
          // The offered pool leaves out what this caller may not take (a live claim, a task reserved
          // for its author, its own submission). A task that IS on the board is refused for the
          // real reason, not as missing from the project.
          const listed = pool.issues.find((i) => i.number === options.issueNumber);
          const listedItem = listed && this.pool.selectProjectItem(listed, options.projectId);
          if (listed && listedItem) {
            const refusal = this.pool.directAssignmentRefusal(
              listed,
              listedItem,
              options,
              new Set(pool.issues.map((i) => i.number))
            );
            const holder = live.has(listed.number)
              ? issueClaims.find((c) => c.issueNumber === listed.number)?.agentId
              : undefined;
            if (!refusal && submitted && !submitted.has(listed.number)) {
              return {
                success: false,
                code: "NOT_IN_REVIEW",
                message: `Task #${listed.number} is not awaiting review: no agent submitted it (board status alone is not a submission)`,
              };
            }
            return {
              success: false,
              ...(refusal ?? {
                code: "TASK_NOT_CLAIMABLE" as const,
                message: holder
                  ? `Task #${options.issueNumber} is in the project but is claimed by agent ${holder}`
                  : `Task #${options.issueNumber} is in the project but is not offered to this agent now: it is reserved for its author or was submitted by this agent's own tree`,
              }),
            };
          }
          // The pool is the project's open items: a miss means the issue is not
          // an open item of that project.
          return {
            success: false,
            code: "ISSUE_NOT_IN_PROJECT",
            message: `Issue #${options.issueNumber} is not in project ${options.projectId} (or is not an open issue there)`,
          };
        }
        if (!this.pool.selectProjectItem(target, options.projectId)) {
          return {
            success: false,
            code: "ISSUE_NOT_IN_PROJECT",
            message: `Issue #${options.issueNumber} is not in project ${options.projectId}`,
          };
        }
        const refusal = this.pool.directAssignmentRefusal(
          target,
          this.pool.selectProjectItem(target, options.projectId),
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
            ? this.pool.pickCandidate(issues, options, claimant.capabilities, viewOrder)
            : options.strategy === "ai"
              ? await this.pool.pickCandidateWithAI(issues, options, claimant, viewOrder)
              : this.pool.pickCandidate(issues, options, claimant.capabilities, viewOrder);
        // A task tracked on several boards may be claimed on another one. That
        // is only visible per issue, so the chosen candidate is verified lazily.
        const choose = async () => {
          let chosen = await pick();
          for (
            let checks = 0;
            chosen?.issue.onOtherBoards && checks < MAX_OTHER_BOARD_CHECKS;
            checks++
          ) {
            const picked = chosen.issue;
            const item = this.pool.selectProjectItem(picked, options?.projectId);
            if (!item || !(await this.ctx.board.claimedOnAnotherBoard(picked.number, item.id))) {
              break;
            }
            issues = issues.filter((i) => i.number !== picked.number);
            chosen = await pick();
          }
          return chosen;
        };
        candidate = await choose();
        // A pool read filtered by label can trail GitHub's search index (a label added a moment
        // ago): before answering that no task is free, look at the whole board once.
        if (!candidate && pool.widen) {
          issues = await offered(await pool.widen());
          candidate = await choose();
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
      const projectItem = this.pool.selectProjectItem(candidate.issue, options?.projectId);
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
      try {
        // After the first use in a process this is a no-op; a project that cannot be
        // provisioned is refused before the registry is touched.
        await this.fieldProvisioner.ensure(projectItem.project.id);
      } catch (error) {
        if (
          error instanceof MissingAgentFieldError ||
          error instanceof AgentFieldProvisioningError
        ) {
          return { success: false, code: "PROJECT_FIELDS_MISSING", message: error.message };
        }
        throw error;
      }
      // The board's field ids are read while the registry commits (a cache hit within five minutes
      // of the last read): the projection needs them the moment the commit answers. A read that
      // fails here is made again by the projection, which reports it.
      this.ctx.board.loadFieldMap(projectItem.project.id).catch(() => undefined);
      // The claim and the agent's current task are ONE registry commit, so a
      // failure can never leave one without the other. Field-level on the record
      // as stored now: a debit or budget change that landed since it was read is
      // kept. A claim held by a deregistered agent is taken over (nobody could
      // release it any more).
      const taskId = String(candidate.issue.number);
      let acquisition: AtomicAcquisition;
      try {
        acquisition = await this.agentStore.acquireIssueClaimWithAgent(claim, (fresh) => {
          // Decided on the record as stored NOW, inside the atomic commit: a parallel checkout
          // of this agent or a debit that landed after the gate must not be overwritten (AG-03, AG-04).
          const refusal = checkoutRefusal(fresh, taskId);
          if (refusal) return { refuse: refusal };
          return {
            ...fresh,
            currentTaskId: taskId,
            currentTaskTitle: candidate.issue.title,
            status: "working",
            lastHeartbeat: claimedAt,
            reworkReservation: undefined,
          };
        });
      } catch (error) {
        // Every attempt lost the compare-and-swap to concurrent claimants: nothing was claimed.
        if (error instanceof RegistryContentionError) {
          return {
            success: false,
            code: "CLAIM_CONFLICT",
            message: `${error.message} Nothing was claimed.`,
          };
        }
        if (error instanceof AgentNotFoundError) {
          return { success: false, code: "AGENT_NOT_FOUND", message: error.message };
        }
        throw error;
      }
      if ("refused" in acquisition) {
        const held = parseTaskId(agent.currentTaskId);
        return {
          success: false,
          code: acquisition.refused.code,
          message: acquisition.refused.message,
          ...(acquisition.refused.code === "TASK_ALREADY_HELD" && held !== undefined
            ? { issueNumber: held }
            : {}),
        };
      }
      if (!acquisition.acquired) {
        return {
          success: false,
          code: "CLAIM_CONFLICT",
          message: `Task #${issueNumber} is held by ${acquisition.holder.agentId} — try again, or pick another task`,
        };
      }

      // The registry has decided; what the answer needs is read while the board is written.
      // A projection that fails discards the claim and the task pointer.
      // Feedback from an earlier rejection lives on the issue itself; a resumed
      // or re-claimed task must hand it to the agent that now does the rework.
      const reworkRead = this.reworkFeedback(candidate.issue.number).catch(() => undefined);

      try {
        await this.ctx.projectClaim(
          projectItem,
          issueNumber,
          agentId,
          claimedAt,
          claim.kind,
          startedAtOf(projectItem)
        );
      } catch (error) {
        // One commit drops the claim and the task pointer together.
        await this.abandonClaim(issueNumber, agentId, String(issueNumber));
        if (
          error instanceof MissingAgentFieldError ||
          error instanceof AgentFieldProvisioningError
        ) {
          return { success: false, code: "PROJECT_FIELDS_MISSING", message: error.message };
        }
        throw error;
      }

      const labels = candidate.issue.labels.nodes.map((l) => l.name);
      const branchSuggestion = buildBranchName(candidate.issue.number, candidate.issue.title);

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
          branchSuggestion,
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
        branchSuggestion,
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

      // Where the claim lives is read while the agent is: the two reads are independent. A refusal
      // below never awaits it, so its failure must not go unhandled.
      const resolved = this.ctx.resolveClaimItem(issueNumber, [agentId]);
      resolved.catch(() => undefined);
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

      // A submission awaiting review is not a claim to give back: a reviewer may hold the issue,
      // and dropping the submitter's pointer would leave the task in review with no submitter.
      // Taking it back is withdraw_submission.
      if (agent.status === "needs_review") {
        return {
          success: false,
          code: "CLAIM_HELD",
          message:
            `Task ${taskId} is submitted for review by ${agentId} and cannot be released: the review decides it. ` +
            `To take it back and keep working, call withdraw_submission (refused once a reviewer has claimed it).`,
        };
      }

      // The board is cleared, then the claim and the task pointer are dropped in ONE registry
      // commit. If the board write fails the agent keeps its claim intact and gets a meaningful
      // failure instead of a pretend-claimable task.
      const warnings: string[] = [];
      let releasedProjectId: string | undefined;
      try {
        const end = await this.ctx.endClaim({
          issueNumber,
          holders: [agentId],
          agentIds: [agentId],
          resolved,
          boardStatus: "released",
          mutateAgent: (fresh) => (fresh.currentTaskId === taskId ? withoutTask(fresh) : fresh),
        });
        releasedProjectId = end.projectId;
      } catch (error) {
        if (error instanceof ClaimLostError) {
          return this.ctx.claimLostRefusal(error, agentId, taskId, "its claim was left untouched");
        }
        return {
          success: false,
          code: "RELEASE_FAILED",
          message: `Failed to release task ${taskId}: ${reasonOf(error)}`,
        };
      }

      await this.ctx.commentBestEffort(
        issueNumber,
        [
          "## Agent Released Task",
          "",
          `**Agent:** ${agent.name} (\`${agentId}\`)`,
          `**Reason:** ${reason ?? "none given"}`,
          `**Released at:** ${new Date().toISOString()}`,
        ].join("\n"),
        warnings
      );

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
       * What the task actually took, in the unit of the project's Estimate field. Recorded
       * against that estimate to calibrate planning; ignored (with a warning) when the task
       * has no Estimate.
       */
      actualPoints?: number;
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

      if (!options?.reviewedByMerge && (await this.ctx.opsPolicy.get()).workLoop.requireReview) {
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
      let estimate: number | undefined;
      try {
        const claimed = (await this.ctx.resolveClaimItem(issueNumber, [agentId])).item;
        projectId = claimed?.projectId;
        estimate = claimed?.estimate;
      } catch (error) {
        if (!(error instanceof ClaimLostError)) throw error;
        return this.ctx.claimLostRefusal(error, agentId, taskId, "nothing was completed");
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

      // The board is cleared, then the claim, the task pointer and the agent's status go in ONE
      // registry commit; the subagents (they only worked on this task) go in one more.
      try {
        await this.ctx.endClaim({
          issueNumber,
          holders: [agentId],
          agentIds: [agentId],
          boardStatus: "completed",
          mutateAgent: (fresh) => (fresh.currentTaskId === taskId ? withoutTask(fresh) : fresh),
        });
      } catch (error) {
        return {
          success: false,
          code: error instanceof ClaimLostError ? "CLAIM_LOST" : "CLAIM_CLEAR_FAILED",
          message:
            `Task ${taskId} NOT completed: its claim could not be ended (${reasonOf(error)}). ` +
            `The agent still holds the task; retry complete_task.`,
        };
      }

      const commentLines = [
        COMPLETION_MARKER,
        "",
        `**Agent:** ${agent.name} (\`${agentId}\`)`,
        `**Summary:** ${summary}`,
      ];
      if (options?.prNumber) {
        commentLines.push(`**Pull Request:** #${options.prNumber}`);
      }
      commentLines.push(`**Completed at:** ${new Date().toISOString()}`);
      await this.ctx.commentBestEffort(issueNumber, commentLines.join("\n"), warnings);

      await this.agentStore.removeSubagents(agentId).catch((error) => {
        warnings.push(`Could not deregister the subagents of ${agentId}: ${reasonOf(error)}`);
      });

      if (options?.actualPoints !== undefined) {
        await this.recordCalibration(projectId, taskId, estimate, options.actualPoints, warnings);
      }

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

  /** Persist actual vs estimated effort; the task is already complete, so a failure is only a warning. */
  private async recordCalibration(
    projectId: string | undefined,
    taskId: string,
    estimate: number | undefined,
    actualPoints: number,
    warnings: string[]
  ): Promise<void> {
    if (projectId === undefined || estimate === undefined || estimate <= 0) {
      warnings.push(
        `actualPoints was not recorded: task ${taskId} has no Estimate on its project board, so there is nothing to calibrate against.`
      );
      return;
    }
    try {
      await this.ctx.calibration().record({
        projectId,
        taskId,
        estimatedPoints: estimate,
        actualPoints,
      });
    } catch (error) {
      warnings.push(`Could not record the calibration for task ${taskId}: ${reasonOf(error)}`);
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
      // reviewer owns the next step. The beat is the submitter's liveness (a
      // crashed submitter must be told from a live one); it never changes the
      // agent's needs_review status nor touches the review item.
      if (agent.status === "needs_review" && agent.currentTaskId) {
        await this.recordSubmitterBeat(agent, heartbeat.timestamp);
        return {
          success: true,
          message: `Heartbeat acknowledged for agent ${heartbeat.agentId}`,
          notice: `Task ${agent.currentTaskId} is awaiting review; your liveness was recorded. Wait for the verdict.`,
        };
      }

      // The board shows a blocked task and gets its in_progress back with the
      // next working beat. Only a change is written; the registry status
      // tells what the board was last told.
      const taskState = claimStateOf(agent.status === "blocked" ? "blocked" : "in_progress");
      let boardStatus: "blocked" | "in_progress" | undefined =
        agent.status === "budget_exhausted"
          ? undefined
          : heartbeat.status === "blocked" && canTransition(taskState, "block")
            ? "blocked"
            : heartbeat.status === "working" && canTransition(taskState, "unblock")
              ? "in_progress"
              : undefined;

      const taskId = heartbeat.taskId ?? agent.currentTaskId;
      const issueNumber = parseTaskId(taskId);
      if (issueNumber !== undefined) {
        const byId = new Map(registry.map((a) => [a.id, a]));
        const claimantIds = claimantChain(agent, byId);
        // A reviewer's claim leaves the item in `review`: a beat only keeps it alive, it never
        // moves the item to blocked or in_progress. The kind is the registry's, read only when a
        // status would be written.
        if (boardStatus !== undefined) {
          const claim = await this.agentStore.getIssueClaim(issueNumber);
          if (claim?.kind === "review") boardStatus = undefined;
        }
        const write = () =>
          this.heartbeats.writeHeartbeat({
            issueNumber,
            claimantIds,
            timestamp: heartbeat.timestamp,
            progress: heartbeat.progress,
            workBranch: heartbeat.currentBranch,
            boardStatus,
          });
        try {
          try {
            await write();
          } catch (error) {
            if (
              error instanceof ClaimNotHeldError &&
              (await this.restoreProjection(issueNumber, claimantIds))
            ) {
              // The registry says the claim is the caller's and the board lost it (a crash
              // between the registry commit and the board write): the projection is restored.
              await write();
            } else {
              if (!(error instanceof MissingAgentFieldError)) throw error;
              // A legacy project: create the missing fields (additive), drop the
              // cached target that lacks them, and write once more.
              await this.fieldProvisioner.heal(error.projectId);
              this.heartbeats.forget(issueNumber);
              await write();
            }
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
      // An agent whose rework hold is open keeps its registry beat fresh: the pool judges the
      // hold by it, and an idle agent's beat would otherwise land only every `staleMs`.
      const holdRefreshMs = agent.reworkReservation
        ? (staleMinutesFor((await this.ctx.opsPolicy.get()).stale, agent.role) * 60_000) /
          REGISTRY_BEATS_PER_LIMIT
        : undefined;
      // What this beat changes on the registry record. An exhausted budget is
      // not the agent's to overwrite: only a budget change clears it.
      const registryChange = (current: Agent): { exhausted: boolean; next?: Agent } => {
        const exhausted = current.status === "budget_exhausted";
        const holdsTask = (heartbeat.taskId ?? current.currentTaskId) !== undefined;
        // Only an agent holding a task is `working`/`blocked`: a taskless beat must not flip an
        // idle agent out of the assignable pool (it only proves liveness), and it repairs a
        // taskless record left `working`/`blocked`/`offline` (it would never be assignable).
        const status = exhausted
          ? current.status
          : holdsTask
            ? heartbeat.status
            : current.status === "offline" ||
                current.status === "working" ||
                current.status === "blocked"
              ? "idle"
              : current.status;
        const coldChanged = current.status !== status;
        const idleStale = !holdsTask && ageMs(current.lastHeartbeat, Date.now()) >= staleMs;
        const holdStale =
          holdRefreshMs !== undefined &&
          current.reworkReservation !== undefined &&
          ageMs(current.lastHeartbeat, Date.now()) >= holdRefreshMs;
        // A record another process registered is this process's now that it beats for it
        // (a record without an instance, from before identities, is left alone).
        const instanceChanged =
          current.instanceId !== undefined && current.instanceId !== PROCESS_INSTANCE_ID;
        return coldChanged || idleStale || holdStale || instanceChanged
          ? {
              exhausted,
              next: {
                ...current,
                status,
                lastHeartbeat: heartbeat.timestamp,
                ...(instanceChanged ? { instanceId: PROCESS_INSTANCE_ID } : {}),
              },
            }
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

  /**
   * Record the beat of a submitter awaiting review as its liveness on the registry record (the
   * review item has no claim to carry it). Written only when the stored beat is older than a
   * fraction of the role's stale limit, so steady beats cost few registry commits; guarded so a
   * verdict or withdrawal that landed meanwhile keeps its record untouched.
   */
  private async recordSubmitterBeat(agent: Agent, timestamp: string): Promise<void> {
    const limitMs = staleMinutesFor((await this.ctx.opsPolicy.get()).stale, agent.role) * 60_000;
    if (ageMs(agent.lastHeartbeat, Date.now()) < limitMs / REGISTRY_BEATS_PER_LIMIT) return;
    await this.agentStore.updateAgent(agent.id, (fresh) =>
      fresh.status === "needs_review" && fresh.currentTaskId === agent.currentTaskId
        ? { ...fresh, lastHeartbeat: timestamp }
        : fresh
    );
  }

  /**
   * Put the board projection of a registry claim back when the board no longer shows it. The
   * registry decides who holds an issue; the board is only its projection, and a crash between
   * the registry commit and the board write leaves the claim unprojected.
   *
   * @returns whether the registry claim names one of `claimantIds` and was re-projected.
   */
  private async restoreProjection(
    issueNumber: number,
    claimantIds: readonly string[]
  ): Promise<boolean> {
    const claim = await this.agentStore.getIssueClaim(issueNumber);
    if (!claim?.itemId || !claim.projectId || !claimantIds.includes(claim.agentId)) return false;
    // The board lost the claim, not necessarily the item's first start: read it before writing one.
    const startedAt =
      claim.kind === "work"
        ? (await this.ctx.board.readClaimItems(issueNumber)).find((i) => i.id === claim.itemId)
            ?.startedAt
        : undefined;
    await this.ctx.projectClaim(
      { id: claim.itemId, project: { id: claim.projectId } },
      issueNumber,
      claim.agentId,
      claim.claimedAt,
      claim.kind,
      startedAt
    );
    return true;
  }

  /**
   * `checkout_task` from an agent that already holds `issueNumber`: when the registry claim is the
   * agent's but its board item shows no claimant (a crash between the registry commit and the
   * board projection), the projection is restored and the held task is answered as a successful
   * checkout. `undefined` in every other case: the caller gets the ordinary `TASK_ALREADY_HELD`.
   */
  private async restoreHeldProjection(
    agent: Agent,
    issueNumber: number,
    issueClaims: readonly IssueClaim[]
  ): Promise<TaskCheckoutResult | undefined> {
    const claim = issueClaims.find((c) => c.issueNumber === issueNumber && c.agentId === agent.id);
    if (!claim?.projectId || agent.status === "needs_review") return undefined;
    const config = this.factory.getConfig();
    const pool = await this.pool.readClaimPool(config.owner, config.repo, {
      projectId: claim.projectId,
      issueNumber,
    });
    const issue = pool.issues.find((i) => i.number === issueNumber);
    const item = issue && this.pool.selectProjectItem(issue, claim.projectId);
    if (!issue || !item) return undefined;
    const claimedBy = item.fieldValues.nodes.find(
      (fv) => fv.field?.name === AGENT_FIELDS.CLAIMED_BY
    )?.text;
    if (claimedBy) return undefined;

    await this.ctx.projectClaim(
      item,
      issueNumber,
      agent.id,
      claim.claimedAt,
      claim.kind,
      startedAtOf(item)
    );
    const labels = issue.labels.nodes.map((l) => l.name);
    const branchSuggestion = buildBranchName(issue.number, issue.title);
    return {
      success: true,
      issueId: issue.id,
      issueNumber: issue.number,
      issueTitle: issue.title,
      issueBody: issue.body ?? "",
      labels,
      milestone: issue.milestone?.title,
      branchSuggestion,
      claimedAt: claim.claimedAt,
      reworkFeedback: await this.reworkFeedback(issue.number).catch(() => undefined),
      message: `Task #${issue.number} was already yours: its board claim was missing and has been restored`,
    };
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
   * Undo a checkout whose board write did not land: clear any board claim the agent wrote and
   * drop its claim and task pointer in one commit. Best effort, never throws: the caller is
   * already reporting the original failure.
   */
  private async abandonClaim(issueNumber: number, agentId: string, taskId: string): Promise<void> {
    const mutateAgent = (fresh: Agent) =>
      fresh.currentTaskId === taskId ? withoutTask(fresh) : fresh;
    try {
      await this.ctx.endClaim({
        issueNumber,
        holders: [agentId],
        agentIds: [agentId],
        boardStatus: "released",
        mutateAgent,
      });
    } catch (error) {
      this.logger.warn(`Could not roll back the claim of ${agentId} on #${issueNumber}`, error);
      await this.agentStore
        .releaseIssueClaimWithAgent(issueNumber, [agentId], [agentId], mutateAgent)
        .catch(() => undefined);
    }
  }
}

function buildBranchName(issueNumber: number, title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  return `agent/${issueNumber}-${slug}`;
}
