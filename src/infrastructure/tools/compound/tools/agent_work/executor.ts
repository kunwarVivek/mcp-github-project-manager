import type { WorkProduct } from "../../../../../domain/agent-orchestration-types";
import { type ActionOutcome, failedOutcome, okOutcome } from "../../../../../domain/contract";
import { AgentContextService } from "../../../../../services/agent/AgentContextService";
import { AgentHeartbeatResolver } from "../../../../../services/agent/AgentHeartbeatResolver";
import { AgentRegistrationService } from "../../../../../services/agent/AgentRegistrationService";
import { TaskCheckoutService } from "../../../../../services/agent/TaskCheckoutService";
import { WorkProductService } from "../../../../../services/agent/WorkProductService";
import { WorkValidationService } from "../../../../../services/agent/WorkValidationService";
import { ItemHeartbeatStore } from "../../../../agent/ItemHeartbeatStore";
import { WorkProductStore } from "../../../../agent/WorkProductStore";
import { currentPrincipal } from "../../../../mcp/caller-context";
import { getAgentQueryService, getSharedAgentStore } from "../../../shared-services";
import { createGitHubFactory } from "../../../tool-factory";
import { nextAction } from "../../shared/contract";
import { unknownAction } from "../../shared/errors";
import { withoutAction } from "../../shared/routing";
import { getSnapshotService } from "../../shared/services";
import { executeCheckWorkStatus } from "./check-work-status";
import {
  checkoutActions,
  getMyStateAction,
  nextActionsForState,
  recoveryActions,
  reworkCheckoutActions,
  startWorkActions,
} from "./next-actions";
import { lazyOpsPolicy } from "./ops-policy";
import { type AgentWorkArgs, agentWorkTool } from "./schema";

/** A lifecycle result as the services report it: a refusal always carries a stable `code`. */
interface LifecycleResult {
  success: boolean;
  code?: string;
  message: string;
}

function lifecycleOutcome<R extends LifecycleResult>(
  result: R,
  onSuccess: () => ActionOutcome["nextActions"],
  agentId: string,
  projectId?: string,
  taskId?: string,
  reviewQueue?: boolean
): ActionOutcome<R> {
  return result.success
    ? okOutcome(result, { nextActions: onSuccess() })
    : failedOutcome(result.code ?? "REFUSED", {
        data: result,
        nextActions: recoveryActions(
          result.code ?? "REFUSED",
          agentId,
          projectId,
          taskId,
          reviewQueue
        ),
      });
}

/** Who owns an agent identity: the remote request's principal, else `local`. */
function ownerLogin(): string {
  return currentPrincipal() ?? "local";
}

function checkoutService(): TaskCheckoutService {
  const factory = createGitHubFactory();
  return new TaskCheckoutService(
    factory,
    getSharedAgentStore(),
    undefined,
    undefined,
    undefined,
    undefined,
    lazyOpsPolicy
  );
}

/** The agent that currently holds `taskId`, if any. */
async function holderOf(taskId: string): Promise<{ id: string } | undefined> {
  return (await getSharedAgentStore().listAgents()).find((a) => a.currentTaskId === taskId);
}

/**
 * The way out of "no PR recorded for this task": the holder submits its work product.
 * Without a holder there is no agent to submit as, so nothing is offered.
 */
async function submitWorkProductActions(taskId: string): Promise<ActionOutcome["nextActions"]> {
  const holder = await holderOf(taskId);
  if (!holder) return [];
  return [
    nextAction(
      agentWorkTool,
      {
        action: "submit_work_product",
        agentId: holder.id,
        taskId,
        summary: `Work for #${taskId}`,
      },
      `Record the work product for task ${taskId} with prNumber set to the PR whose description says "Closes #${taskId}", then submit it for review`
    ),
  ];
}

type HeartbeatArgs = Extract<AgentWorkArgs, { action: "heartbeat" }>;

/**
 * After an accepted heartbeat: a working task is finished by submitting it, a
 * blocked one is not (it cannot be handed over): read what it needs, give it
 * back, or beat `working` once the blocker is gone.
 */
function heartbeatActions(args: HeartbeatArgs): ActionOutcome["nextActions"] {
  const { agentId, taskId } = args;
  if (taskId === undefined) {
    return [getMyStateAction(agentId, "See the held task and what to do next")];
  }
  const release = nextAction(
    agentWorkTool,
    {
      action: "release_task",
      agentId,
      taskId,
      reason: args.blockerDescription ?? "Cannot finish",
    },
    "Give the task back if it is blocked or cannot be finished"
  );
  if (args.status === "blocked") {
    return [
      nextAction(
        agentWorkTool,
        { action: "get_handoff_context", taskId },
        `Task ${taskId} is blocked: re-read its scope, dependencies and feedback for a way around the blocker`
      ),
      release,
      nextAction(
        agentWorkTool,
        { action: "heartbeat", agentId, status: "working", taskId },
        "Once the blocker is gone, beat working to clear the blocked mark and keep the claim"
      ),
    ];
  }
  return [
    nextAction(
      agentWorkTool,
      { action: "submit_for_review", agentId, taskId },
      "Hand the work to a reviewer once it is done"
    ),
    release,
  ];
}

interface PrStatus {
  prNumber?: number;
  prState?: string;
  reviewStatus?: string;
}

/**
 * Guidance once a PR exists, by its state: merged or approved work is completed
 * by its holder, a pending review is polled, a draft is polled until it is
 * marked ready, a closed (unmerged) PR needs a new work product.
 */
async function prStateActions(
  taskId: string,
  status: PrStatus
): Promise<ActionOutcome["nextActions"]> {
  const poll = (reason: string) =>
    nextAction(
      agentWorkTool,
      {
        action: "check_work_status",
        taskId,
        ...(status.prNumber !== undefined ? { prNumber: status.prNumber } : {}),
      },
      reason
    );
  if (status.reviewStatus === "changes_requested") {
    return [
      nextAction(
        agentWorkTool,
        { action: "get_handoff_context", taskId },
        "Read the reviewers' feedback before pushing fixes"
      ),
      poll("After pushing fixes, check the PR and review state again"),
    ];
  }
  if (status.prState === "closed") {
    const submit = await submitWorkProductActions(taskId);
    return submit.length > 0
      ? submit
      : [
          nextAction(
            agentWorkTool,
            { action: "get_handoff_context", taskId },
            `The PR was closed unmerged and no agent holds task ${taskId}: read its context, then claim it and open a new PR`
          ),
        ];
  }
  if (status.prState === "merged" || status.reviewStatus === "approved") {
    const holder = await holderOf(taskId);
    return holder === undefined
      ? [
          poll(
            `No agent holds task ${taskId}: claim it, then complete it; check the PR again meanwhile`
          ),
        ]
      : [
          nextAction(
            agentWorkTool,
            {
              action: "complete_task",
              agentId: holder.id,
              taskId,
              summary: `Completed #${taskId}`,
              ...(status.prNumber !== undefined ? { prNumber: status.prNumber } : {}),
            },
            status.prState === "merged"
              ? "The PR is merged: complete the task"
              : "The PR is approved: merge it, then complete the task"
          ),
        ];
  }
  return [
    poll(
      status.prState === "draft"
        ? "The PR is a draft: mark it ready for review, then check again"
        : "Waiting for a review: check the PR and review state again later"
    ),
  ];
}

/** Actions that change which task is claimed or in review: the next insights/brief read must not serve the pre-write snapshot. */
const SNAPSHOT_INVALIDATING: ReadonlySet<string> = new Set([
  "checkout_task",
  "release_task",
  "complete_task",
  "approve_task",
  "reject_task",
  "withdraw_submission",
]);

export async function executeAgentWork(args: AgentWorkArgs): Promise<unknown> {
  const outcome = await runAgentWork(args);
  if (SNAPSHOT_INVALIDATING.has(args.action)) getSnapshotService().invalidate();
  return outcome;
}

async function runAgentWork(args: AgentWorkArgs): Promise<unknown> {
  switch (args.action) {
    case "register": {
      const factory = createGitHubFactory();
      const result = await new AgentRegistrationService(
        getSharedAgentStore(),
        undefined,
        new AgentHeartbeatResolver(new ItemHeartbeatStore(factory)),
        lazyOpsPolicy
      ).register({ ...withoutAction(args), ownerLogin: ownerLogin() });
      if (!result.ok) {
        return failedOutcome(result.code, {
          data: { message: result.message },
          ...(result.limit !== undefined ? { state: { limit: result.limit } } : {}),
          nextActions: recoveryActions(
            result.code,
            result.code === "PRINCIPAL_AGENT_LIMIT" ? args.name : (args.parentAgentId ?? args.name)
          ),
        });
      }
      return okOutcome(result.agent, {
        ...(result.resumed ? { state: { resumed: true } } : {}),
        nextActions: result.resumed
          ? [
              getMyStateAction(
                result.agent.id,
                `${result.agent.name} was already registered: this is its existing record. See the task it holds and its budget before claiming anything`
              ),
            ]
          : checkoutActions(
              result.agent.id,
              `Claim the first task for ${result.agent.name} (${result.agent.id})`,
              undefined
            ),
      });
    }

    case "get_my_state": {
      if ((args.agentId === undefined) === (args.name === undefined)) {
        return failedOutcome("AGENT_REF_INVALID", {
          data: { message: "Pass exactly one of agentId and name." },
          nextActions: recoveryActions("AGENT_REF_INVALID", args.name ?? "<agent name>"),
        });
      }
      const state =
        args.agentId === undefined
          ? await getAgentQueryService().getAgentStateByName(args.name as string, args.runtime, {
              ownerLogin: ownerLogin(),
              staleAfterMinutes: args.staleAfterMinutes,
            })
          : await getAgentQueryService().getAgentState(args.agentId, {
              staleAfterMinutes: args.staleAfterMinutes,
            });
      if (!state) {
        const who = args.agentId ?? (args.name as string);
        return failedOutcome("AGENT_NOT_FOUND", {
          data: { message: `Agent not found: ${who}` },
          nextActions: recoveryActions("AGENT_NOT_FOUND", who),
        });
      }
      return okOutcome(state, { nextActions: nextActionsForState(state) });
    }

    case "checkout_task": {
      const result = await checkoutService().checkoutTask(args.agentId, withoutAction(args));
      return lifecycleOutcome(
        result,
        () =>
          result.issueNumber === undefined
            ? []
            : startWorkActions(args.agentId, String(result.issueNumber)),
        args.agentId,
        args.projectId,
        undefined,
        args.reviewQueue === true
      );
    }

    case "release_task": {
      const result = await checkoutService().releaseTask(args.agentId, args.taskId, args.reason);
      if (!result.success && result.code === "CLAIM_HELD") {
        // A submission awaiting review is ended by withdraw_submission, the one path for it: it
        // takes a live submission back, and ends one that can never be reviewed (issue closed or
        // off every board).
        return failedOutcome("CLAIM_HELD", {
          data: result,
          nextActions: [
            nextAction(
              agentWorkTool,
              { action: "withdraw_submission", agentId: args.agentId, taskId: args.taskId },
              "Take the submission back, or end it when its issue is closed or off the board and it can never be reviewed"
            ),
            getMyStateAction(args.agentId, "See the held task and its review state"),
          ],
        });
      }
      return lifecycleOutcome(
        result,
        () =>
          checkoutActions(
            args.agentId,
            "The task is back in the pool: claim another one",
            result.projectId
          ),
        args.agentId,
        undefined,
        args.taskId
      );
    }

    case "complete_task": {
      const result = await checkoutService().completeTask(args.agentId, args.taskId, args.summary, {
        closeIssue: args.closeIssue,
        prNumber: args.prNumber,
        autoCheckoutNext: args.autoCheckoutNext,
        actualPoints: args.actualPoints,
      });
      return lifecycleOutcome(
        result,
        () =>
          result.nextTask?.success && result.nextTask.issueNumber !== undefined
            ? startWorkActions(args.agentId, String(result.nextTask.issueNumber))
            : checkoutActions(args.agentId, "Claim the next task", result.projectId),
        args.agentId,
        undefined,
        args.taskId
      );
    }

    case "heartbeat": {
      const result = await checkoutService().processHeartbeat({
        ...withoutAction(args),
        timestamp: new Date().toISOString(),
      });
      return lifecycleOutcome(
        result,
        () => heartbeatActions(args),
        args.agentId,
        undefined,
        args.taskId
      );
    }

    case "check_work_status": {
      const { structuredContent: status } = await executeCheckWorkStatus(withoutAction(args));
      if (status.prState !== "none") {
        return okOutcome(status, { nextActions: await prStateActions(args.taskId, status) });
      }
      // No PR is recorded: the holder submits its work product. With no holder the
      // status says so explicitly: there is nothing for anyone to call.
      const nextActions = await submitWorkProductActions(args.taskId);
      return okOutcome(
        nextActions.length > 0
          ? status
          : {
              ...status,
              actionRequired:
                `${status.actionRequired ?? ""} No agent currently holds task ${args.taskId}, so there is nothing to submit: claim it first.`.trim(),
            },
        { nextActions }
      );
    }

    case "get_task_context": {
      const factory = createGitHubFactory();
      const issueNumber = Number(args.taskId);
      const context = await new AgentContextService(factory).getTaskContext(
        args.taskId,
        issueNumber
      );
      return okOutcome(context, {
        nextActions: [
          nextAction(
            agentWorkTool,
            { action: "get_handoff_context", taskId: args.taskId },
            "Add the parent's prior work and rejection feedback to this context"
          ),
        ],
      });
    }

    case "submit_work_product": {
      const factory = createGitHubFactory();
      const product: WorkProduct = {
        id: `wp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        agentId: args.agentId,
        taskId: args.taskId,
        branch: args.branch,
        prNumber: args.prNumber,
        noPrReason: args.noPrReason,
        commitShas: args.commitShas,
        filesChanged: args.filesChanged,
        testResults:
          args.testsTotal != null
            ? {
                passed: args.testsPassed ?? 0,
                failed: args.testsFailed ?? 0,
                skipped: 0,
                total: args.testsTotal,
              }
            : undefined,
        summary: args.summary,
        submittedAt: new Date().toISOString(),
      };
      const result = await new WorkProductService(
        factory,
        new WorkProductStore(factory),
        getSharedAgentStore(),
        lazyOpsPolicy
      ).submitWorkProduct(product);
      if (!result.success) {
        return failedOutcome(result.code, {
          data: { message: result.message },
          nextActions: recoveryActions(result.code, args.agentId, undefined, args.taskId),
        });
      }
      return okOutcome(result.product, {
        ...(result.warnings ? { state: { warnings: result.warnings } } : {}),
        nextActions: [
          nextAction(
            agentWorkTool,
            { action: "submit_for_review", agentId: args.agentId, taskId: args.taskId },
            `Move task ${args.taskId} into the review queue`
          ),
        ],
      });
    }

    case "withdraw_submission": {
      const result = await checkoutService().withdrawSubmission(args.taskId, args.agentId);
      return lifecycleOutcome(
        result,
        () =>
          // A submission that could never be reviewed was ended: the agent holds nothing now.
          "warnings" in result
            ? checkoutActions(
                args.agentId,
                "The submission was ended (it could not be reviewed): claim another task",
                undefined
              )
            : startWorkActions(args.agentId, args.taskId),
        args.agentId,
        undefined,
        args.taskId
      );
    }

    case "submit_for_review": {
      const result = await checkoutService().submitForReview(
        args.agentId,
        args.taskId,
        args.summary
      );
      return lifecycleOutcome(
        result,
        () => [
          nextAction(
            agentWorkTool,
            { action: "check_work_status", taskId: args.taskId },
            "Wait for a review verdict, then check the PR and review state"
          ),
          getMyStateAction(
            args.agentId,
            "Confirm the task is in review and see what to do while waiting"
          ),
        ],
        args.agentId,
        undefined,
        args.taskId
      );
    }

    case "approve_task": {
      const result = await checkoutService().approveTask(
        args.reviewerId,
        args.taskId,
        args.summary
      );
      return lifecycleOutcome(
        result,
        () =>
          checkoutActions(
            args.reviewerId,
            "Take the next task awaiting review",
            result.projectId,
            true
          ),
        args.reviewerId,
        undefined,
        args.taskId
      );
    }

    case "reject_task": {
      const result = await checkoutService().rejectTask(
        args.reviewerId,
        args.taskId,
        args.feedback
      );
      return lifecycleOutcome(
        result,
        () => [
          ...(result.releasedAgentIds ?? [])
            .filter((id) => id !== args.reviewerId)
            .flatMap((id) =>
              reworkCheckoutActions(
                id,
                Number(args.taskId),
                `Take task ${args.taskId} back for rework: the rejection feedback comes back as reworkFeedback, and the task is held for you`,
                result.projectId
              )
            ),
          ...checkoutActions(
            args.reviewerId,
            "Take the next task awaiting review",
            result.projectId,
            true
          ),
        ],
        args.reviewerId,
        undefined,
        args.taskId
      );
    }

    case "validate_work_product": {
      const factory = createGitHubFactory();
      const checkout = checkoutService();
      const validation = await new WorkValidationService(
        factory,
        new WorkProductStore(factory),
        (n) => checkout.getReworkFeedback(n)
      ).validate(Number(args.taskId));
      return okOutcome(validation);
    }

    case "get_handoff_context": {
      const factory = createGitHubFactory();
      const checkout = checkoutService();
      const handoff = await new WorkValidationService(factory, new WorkProductStore(factory), (n) =>
        checkout.getReworkFeedback(n)
      ).handoffContext(Number(args.taskId));
      return okOutcome(handoff);
    }

    default:
      return unknownAction("agent_work", (args as { action: string }).action);
  }
}
