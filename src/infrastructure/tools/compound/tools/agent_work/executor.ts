import { type ActionOutcome, failedOutcome, okOutcome } from "../../../../../domain/contract";
import { AgentBudgetService } from "../../../../../services/agent/AgentBudgetService";
import { AgentContextService } from "../../../../../services/agent/AgentContextService";
import { AgentHeartbeatResolver } from "../../../../../services/agent/AgentHeartbeatResolver";
import { AgentMetricsService } from "../../../../../services/agent/AgentMetricsService";
import { AgentQueryService } from "../../../../../services/agent/AgentQueryService";
import { AgentRegistrationService } from "../../../../../services/agent/AgentRegistrationService";
import { TaskCheckoutService } from "../../../../../services/agent/TaskCheckoutService";
import { WorkValidationService } from "../../../../../services/agent/WorkValidationService";
import { ItemHeartbeatStore } from "../../../../agent/ItemHeartbeatStore";
import { WorkProductStore } from "../../../../agent/WorkProductStore";
import { executeCheckWorkStatus } from "../../../agent-orchestration-tools";
import { getSharedAgentStore } from "../../../shared-services";
import { createGitHubFactory } from "../../../tool-factory";
import { nextAction } from "../../shared/contract";
import { unknownAction } from "../../shared/errors";
import { withoutAction } from "../../shared/routing";
import {
  checkoutAction,
  getMyStateAction,
  nextActionsForState,
  recoveryActions,
  startWorkActions,
} from "./next-actions";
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
  agentId: string | undefined,
  projectId?: string
): ActionOutcome<R> {
  return result.success
    ? okOutcome(result, { nextActions: onSuccess() })
    : failedOutcome(result.code ?? "REFUSED", {
        data: result,
        nextActions: recoveryActions(result.code ?? "REFUSED", agentId, projectId),
      });
}

function checkoutService(): TaskCheckoutService {
  const factory = createGitHubFactory();
  return new TaskCheckoutService(factory, getSharedAgentStore(), new AgentContextService(factory));
}

export async function executeAgentWork(args: AgentWorkArgs): Promise<unknown> {
  switch (args.action) {
    case "register": {
      const result = await new AgentRegistrationService(getSharedAgentStore()).register(
        withoutAction(args)
      );
      if (!result.ok) return failedOutcome(result.code, { data: { message: result.message } });
      return okOutcome(result.agent, {
        nextActions: [
          checkoutAction(
            result.agent.id,
            `Claim the first task for ${result.agent.name} (${result.agent.id})`
          ),
        ],
      });
    }

    case "get_my_state": {
      const factory = createGitHubFactory();
      const store = getSharedAgentStore();
      const checkout = checkoutService();
      const state = await new AgentQueryService({
        factory,
        store,
        budgets: new AgentBudgetService(store),
        heartbeats: new AgentHeartbeatResolver(new ItemHeartbeatStore(factory)),
        workProducts: new WorkProductStore(factory),
        completedToday: () =>
          new AgentMetricsService(
            factory,
            store,
            new WorkProductStore(factory)
          ).getCompletedToday(),
        reworkFeedback: (issueNumber) => checkout.getReworkFeedback(issueNumber),
      }).getAgentState(args.agentId, { staleAfterMinutes: args.staleAfterMinutes });
      if (!state) {
        return failedOutcome("AGENT_NOT_FOUND", {
          data: { message: `Agent not found: ${args.agentId}` },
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
        args.projectId
      );
    }

    case "release_task": {
      const result = await checkoutService().releaseTask(args.agentId, args.taskId, args.reason);
      return lifecycleOutcome(
        result,
        () => [checkoutAction(args.agentId, "The task is back in the pool: claim another one")],
        args.agentId
      );
    }

    case "complete_task": {
      const result = await checkoutService().completeTask(args.agentId, args.taskId, args.summary, {
        closeIssue: args.closeIssue,
        prNumber: args.prNumber,
        autoCheckoutNext: args.autoCheckoutNext,
      });
      return lifecycleOutcome(
        result,
        () =>
          result.nextTask?.success && result.nextTask.issueNumber !== undefined
            ? startWorkActions(args.agentId, String(result.nextTask.issueNumber))
            : [checkoutAction(args.agentId, "Claim the next task")],
        args.agentId
      );
    }

    case "heartbeat": {
      const result = await checkoutService().processHeartbeat({
        ...withoutAction(args),
        timestamp: new Date().toISOString(),
      });
      return lifecycleOutcome(
        result,
        () =>
          args.taskId === undefined
            ? [getMyStateAction(args.agentId, "See the held task and what to do next")]
            : [
                nextAction(
                  agentWorkTool,
                  { action: "submit_for_review", agentId: args.agentId, taskId: args.taskId },
                  "Hand the work to a reviewer once it is done"
                ),
                nextAction(
                  agentWorkTool,
                  {
                    action: "release_task",
                    agentId: args.agentId,
                    taskId: args.taskId,
                    reason: args.blockerDescription ?? "Cannot finish",
                  },
                  "Give the task back if it is blocked or cannot be finished"
                ),
              ],
        args.agentId
      );
    }

    case "check_work_status": {
      const { structuredContent: status } = await executeCheckWorkStatus(withoutAction(args));
      return okOutcome(status, {
        nextActions:
          status.reviewStatus === "changes_requested"
            ? [
                nextAction(
                  agentWorkTool,
                  { action: "get_handoff_context", taskId: args.taskId },
                  "Read the reviewers' feedback before pushing fixes"
                ),
              ]
            : [],
      });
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
        args.agentId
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
        () => [checkoutAction(args.reviewerId, "Take the next task awaiting review", true)],
        args.reviewerId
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
            .map((id) =>
              checkoutAction(
                id,
                `Pick task ${args.taskId} up again: the rejection feedback comes back as reworkFeedback`
              )
            ),
          checkoutAction(args.reviewerId, "Take the next task awaiting review", true),
        ],
        args.reviewerId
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
