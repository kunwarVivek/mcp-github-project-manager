import type { NextAction } from "../../../../../domain/contract";
import type { AgentState } from "../../../../../services/agent/AgentQueryService";
import { nextAction } from "../../shared/contract";
import { agentManageTool } from "../agent_manage/schema";
import { agentWorkTool } from "./schema";

/** The calls that work a freshly claimed task: read its handoff context, then report progress. */
export function startWorkActions(agentId: string, taskId: string): NextAction[] {
  return [
    nextAction(
      agentWorkTool,
      { action: "get_handoff_context", taskId },
      `Read the scope, acceptance criteria and any rework feedback of task ${taskId} before starting`
    ),
    nextAction(
      agentWorkTool,
      { action: "heartbeat", agentId, status: "working", taskId },
      `Report liveness while working on ${taskId} so it is not reclaimed as stale`
    ),
  ];
}

/** Claim the next task: the way out of idle, a release, a completion or a verdict. */
export function checkoutAction(agentId: string, reason: string, reviewQueue = false): NextAction {
  return nextAction(
    agentWorkTool,
    { action: "checkout_task", agentId, ...(reviewQueue ? { reviewQueue: true } : {}) },
    reason
  );
}

export function getMyStateAction(agentId: string, reason: string): NextAction {
  return nextAction(agentWorkTool, { action: "get_my_state", agentId }, reason);
}

/** What to do after a refused lifecycle call, keyed by the refusal's stable code. */
export function recoveryActions(
  code: string,
  agentId: string | undefined,
  projectId?: string
): NextAction[] {
  if (agentId === undefined) return [];
  switch (code) {
    case "NOT_TASK_OWNER":
    case "NOT_HOLDING_TASK":
    case "TASK_ALREADY_HELD":
    case "CLAIM_LOST":
      return [getMyStateAction(agentId, "See which task the agent actually holds and its state")];
    case "BUDGET_EXHAUSTED":
      return [
        nextAction(
          agentManageTool,
          { action: "get_budget", agentId },
          "Inspect the exhausted budget; a human must raise or reset it with set_budget"
        ),
      ];
    case "PROJECT_FIELDS_MISSING":
      return projectId === undefined
        ? []
        : [
            nextAction(
              agentManageTool,
              { action: "setup_fields", projectId },
              "Create the agent_* fields the project is missing, then retry"
            ),
          ];
    default:
      return [];
  }
}

/** The obvious next step for an agent given its own state. */
export function nextActionsForState(state: AgentState): NextAction[] {
  const { agent, task, budget, heartbeat } = state;
  const exhausted = agent.status === "budget_exhausted" || budget?.isExhausted === true;

  if (task === null) {
    return exhausted
      ? [
          nextAction(
            agentManageTool,
            { action: "get_budget", agentId: agent.id },
            "The budget is exhausted: a human must raise or reset it before the agent can claim work"
          ),
        ]
      : [checkoutAction(agent.id, "The agent holds no task: claim the next one")];
  }

  if (exhausted) {
    return [
      nextAction(
        agentWorkTool,
        {
          action: "release_task",
          agentId: agent.id,
          taskId: task.taskId,
          reason: "Budget exhausted",
        },
        "The budget is exhausted: stop work and give the task back"
      ),
    ];
  }

  if (agent.status === "needs_review") {
    return [
      nextAction(
        agentWorkTool,
        { action: "check_work_status", taskId: task.taskId },
        `Task ${task.taskId} is awaiting review: check the verdict`
      ),
    ];
  }

  const actions: NextAction[] = [];
  if (state.reworkFeedback) {
    actions.push(
      nextAction(
        agentWorkTool,
        { action: "get_handoff_context", taskId: task.taskId },
        `Task ${task.taskId} was rejected: read the feedback before continuing`
      )
    );
  }
  actions.push(
    nextAction(
      agentWorkTool,
      { action: "heartbeat", agentId: agent.id, status: "working", taskId: task.taskId },
      heartbeat.isStale
        ? `No heartbeat for ${heartbeat.ageMinutes ?? "?"} min (limit ${heartbeat.staleAfterMinutes}): beat now or the task is reclaimed`
        : "Report progress on the held task"
    ),
    nextAction(
      agentWorkTool,
      { action: "submit_for_review", agentId: agent.id, taskId: task.taskId },
      "Hand the finished work to a reviewer"
    ),
    nextAction(
      agentWorkTool,
      { action: "release_task", agentId: agent.id, taskId: task.taskId, reason: "Cannot finish" },
      "Give the task back if it cannot be finished"
    )
  );
  return actions;
}
