import type { TaskRefusalCode } from "../../../../../domain/agent-orchestration-types";
import type { NextAction } from "../../../../../domain/contract";
import type { AgentState } from "../../../../../services/agent/AgentQueryService";
import { defaultProjectId } from "../../../../../services/project/default-project";
import { nextAction } from "../../shared/contract";
import { insightsTool } from "../insights/schema";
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

/**
 * Claim the next task: the way out of idle, a release, a completion or a verdict.
 * The claim names its project: the one the call used, else the server's `PROJECT_ID`.
 * With neither known, the way forward is to pick a project first.
 */
export function checkoutActions(
  agentId: string,
  reason: string,
  projectId: string | undefined,
  reviewQueue = false
): NextAction[] {
  const project = projectId ?? defaultProjectId();
  if (project === undefined) return [chooseProjectAction()];
  return [
    nextAction(
      agentWorkTool,
      {
        action: "checkout_task",
        agentId,
        projectId: project,
        ...(reviewQueue ? { reviewQueue: true } : {}),
      },
      reason
    ),
  ];
}

/** Claim exactly `issueNumber`: the rework of a rejected task goes back to its author, not to whoever polls next. */
export function reworkCheckoutActions(
  agentId: string,
  issueNumber: number,
  reason: string,
  projectId: string | undefined
): NextAction[] {
  const project = projectId ?? defaultProjectId();
  if (project === undefined) return [chooseProjectAction()];
  return [
    nextAction(
      agentWorkTool,
      { action: "checkout_task", agentId, projectId: project, issueNumber },
      reason
    ),
  ];
}

/**
 * `discover_tools` is in every role preset; the other tools that could answer are not
 * (`manage_project` belongs to the PM preset, `agent_manage` to the orchestrator's).
 */
function discoverAction(query: string, reason: string): NextAction {
  return { tool: "discover_tools", args: { query }, effect: "read", reason };
}

/** No project is configured or named: find the tool that lists them, then claim from one (`projectId`, or set `PROJECT_ID` on the server). */
function chooseProjectAction(): NextAction {
  return discoverAction(
    "list projects",
    "No project is named and the server has no PROJECT_ID: find the action that lists projects, pick one, then pass its id as projectId"
  );
}

/** The state of an agent named by its registered name, for a caller that lost its id. */
export function getMyStateByNameAction(name: string, reason: string): NextAction {
  return nextAction(agentWorkTool, { action: "get_my_state", name }, reason);
}

export function getMyStateAction(agentId: string, reason: string): NextAction {
  return nextAction(agentWorkTool, { action: "get_my_state", agentId }, reason);
}

/** Refusals of `agent_work` that come from `register` rather than the task lifecycle. */
type RegisterRefusalCode =
  "PARENT_NOT_FOUND" | "HIERARCHY_TOO_DEEP" | "TOO_MANY_SUBAGENTS" | "PRINCIPAL_AGENT_LIMIT";

/** `get_my_state` was given both or neither of `agentId` and `name`. */
type StateRefusalCode = "AGENT_REF_INVALID";

/**
 * Every refusal code `agent_work` can answer with. The `Record` makes a new
 * `TaskRefusalCode` fail to compile until it is listed here, and
 * `recoveryActions` answers every listed code with at least one call.
 */
const REFUSAL_CODE_SET: Record<
  TaskRefusalCode | RegisterRefusalCode | StateRefusalCode | "REFUSED",
  true
> = {
  INVALID_TASK_ID: true,
  AGENT_NOT_FOUND: true,
  NOT_TASK_OWNER: true,
  NOT_HOLDING_TASK: true,
  SUBAGENT_CANNOT_CHECKOUT: true,
  TASK_ALREADY_HELD: true,
  DEBITS_UNSETTLED: true,
  BUDGET_EXHAUSTED: true,
  VIEW_UNUSABLE: true,
  ISSUE_NOT_IN_PROJECT: true,
  NO_TASK_AVAILABLE: true,
  TASK_NOT_CLAIMABLE: true,
  TASK_BLOCKED: true,
  PROJECT_FIELDS_MISSING: true,
  CLAIM_CONFLICT: true,
  CLAIM_LOST: true,
  CLAIM_HELD: true,
  RELEASE_FAILED: true,
  CLOSE_FAILED: true,
  CLAIM_CLEAR_FAILED: true,
  FEEDBACK_NOT_RECORDED: true,
  SELF_REVIEW: true,
  NOT_IN_REVIEW: true,
  REVIEW_REQUIRED: true,
  PR_REQUIRED: true,
  PR_NOT_FOUND: true,
  PR_NOT_LINKED: true,
  PR_CLOSED: true,
  FEEDBACK_REQUIRED: true,
  INVALID_HEARTBEAT_STATUS: true,
  AGENT_KEY_IN_USE: true,
  NOT_A_REVIEWER: true,
  PARENT_NOT_FOUND: true,
  HIERARCHY_TOO_DEEP: true,
  TOO_MANY_SUBAGENTS: true,
  PRINCIPAL_AGENT_LIMIT: true,
  AGENT_REF_INVALID: true,
  REFUSED: true,
};

export const AGENT_WORK_REFUSAL_CODES: readonly string[] = Object.keys(REFUSAL_CODE_SET);

/** Register as a (new) agent: the way out when the id in hand names nobody. */
function registerAction(name: string, reason: string, parentAgentId?: string): NextAction {
  return nextAction(
    agentWorkTool,
    { action: "register", name, ...(parentAgentId ? { parentAgentId } : {}) },
    reason
  );
}

/**
 * What to do after a refused lifecycle call, keyed by the refusal's stable code.
 * Never empty: a refusal always names a call that moves the agent on. `agentId`
 * is the caller (the reviewer for review calls; the parent for a refused
 * subagent registration).
 */
export function recoveryActions(
  code: string,
  agentId: string,
  projectId?: string,
  taskId?: string,
  reviewQueue = false
): NextAction[] {
  switch (code) {
    case "REVIEW_REQUIRED":
      return taskId === undefined
        ? [getMyStateAction(agentId, "See the held task, then submit it for review")]
        : [
            nextAction(
              agentWorkTool,
              { action: "submit_for_review", agentId, taskId },
              "The policy requires a review: hand the work to a reviewer; a different agent closes it with approve_task"
            ),
          ];
    case "PR_REQUIRED":
    case "PR_NOT_FOUND":
    case "PR_NOT_LINKED":
    case "PR_CLOSED":
      return taskId === undefined
        ? [getMyStateAction(agentId, "See the held task, then record a work product with its PR")]
        : [
            nextAction(
              agentWorkTool,
              {
                action: "submit_work_product",
                agentId,
                taskId,
                summary: `Work for #${taskId}`,
              },
              `Record the work product with prNumber set to a PR whose description says "Closes #${taskId}", then submit for review again`
            ),
          ];
    case "SELF_REVIEW":
      return checkoutActions(
        agentId,
        "Take a task awaiting review that someone else submitted",
        projectId,
        true
      );
    case "NO_TASK_AVAILABLE":
      return [
        getMyStateAction(
          agentId,
          reviewQueue
            ? "Nothing is awaiting review right now: check the agent's state, then poll the review queue again later"
            : "Nothing is unclaimed in the project right now: check the agent's state, then try again later or ask the orchestrator for work"
        ),
      ];
    case "NOT_TASK_OWNER":
    case "NOT_HOLDING_TASK":
    case "TASK_ALREADY_HELD":
    case "CLAIM_LOST":
    case "CLAIM_HELD":
      return [getMyStateAction(agentId, "See which task the agent actually holds and its state")];
    case "BUDGET_EXHAUSTED":
      return [
        getMyStateAction(
          agentId,
          "The budget is exhausted: read it from the state; a human must raise or reset it (set_budget) before work resumes"
        ),
      ];
    case "DEBITS_UNSETTLED":
      return [
        getMyStateAction(
          agentId,
          "Token debits of an earlier task are not settled yet: check the budget, then retry"
        ),
      ];
    case "PROJECT_FIELDS_MISSING": {
      const project = projectId ?? defaultProjectId();
      return project === undefined
        ? [chooseProjectAction()]
        : [
            discoverAction(
              "setup_fields",
              `The project is missing the agent_* fields: an orchestrator creates them with agent_manage setup_fields (projectId ${project}); then retry`
            ),
          ];
    }
    case "INVALID_TASK_ID":
      return [
        getMyStateAction(
          agentId,
          'A task id is the GitHub issue number as a digit string, e.g. "42": read the id of the held task from the state'
        ),
      ];
    case "AGENT_NOT_FOUND":
      return [
        registerAction(
          agentId,
          `No agent is registered as ${agentId} (lost context or a mistyped id): register again and use the id it returns`
        ),
      ];
    case "NOT_IN_REVIEW":
      return [
        ...(reviewQueue
          ? checkoutActions(
              agentId,
              "That task is not awaiting review: take one that is from the review queue",
              projectId,
              true
            )
          : []),
        ...(taskId === undefined
          ? []
          : [
              nextAction(
                agentWorkTool,
                { action: "check_work_status", taskId },
                `Task ${taskId} is not awaiting review: check its PR and review state`
              ),
            ]),
        getMyStateAction(agentId, "See which task is in review and what state the agent is in"),
      ];
    case "SUBAGENT_CANNOT_CHECKOUT":
      return [
        getMyStateAction(
          agentId,
          "A subagent works its parent's task and cannot claim its own: read the parent's task from the state"
        ),
      ];
    case "ISSUE_NOT_IN_PROJECT":
    case "VIEW_UNUSABLE":
    case "TASK_NOT_CLAIMABLE":
    case "TASK_BLOCKED":
    case "CLAIM_CONFLICT":
      return checkoutActions(
        agentId,
        "That task cannot be claimed now: claim the next claimable one instead",
        projectId
      );
    case "RELEASE_FAILED":
    case "CLOSE_FAILED":
    case "CLAIM_CLEAR_FAILED":
    case "FEEDBACK_NOT_RECORDED":
      return [getMyStateAction(agentId, "See what the agent still holds, then retry the call")];
    case "FEEDBACK_REQUIRED":
      return taskId === undefined
        ? [getMyStateAction(agentId, "A rejection needs feedback: see the task under review")]
        : [
            nextAction(
              agentWorkTool,
              {
                action: "reject_task",
                reviewerId: agentId,
                taskId,
                feedback: "<what must change before this can be approved>",
              },
              "A rejection needs feedback the author can act on: state what must change"
            ),
          ];
    case "INVALID_HEARTBEAT_STATUS":
      return [
        nextAction(
          agentWorkTool,
          { action: "heartbeat", agentId, status: "working", ...(taskId ? { taskId } : {}) },
          "A heartbeat reports working or blocked; hand work over with submit_for_review"
        ),
      ];
    case "AGENT_KEY_IN_USE":
      // `agentId` is the registered name here: the live process owns that identity.
      return [
        getMyStateByNameAction(
          agentId,
          "Another live process holds this agent identity (its heartbeat is fresh): read the agent's state by name, or register under a different name"
        ),
      ];
    case "NOT_A_REVIEWER":
      return [
        getMyStateAction(
          agentId,
          "The policy reserves approve/reject for agents with the reviewer role: see the agent's role and the review queue, or register a reviewer"
        ),
        ...checkoutActions(agentId, "Review queue: tasks awaiting review", projectId, true),
      ];
    case "AGENT_REF_INVALID":
      return [
        registerAction(
          agentId,
          "Name the agent by exactly one of agentId or name: register returns the id (an identity that already has a record is resumed, not duplicated)"
        ),
      ];
    case "PARENT_NOT_FOUND":
      return [
        registerAction(
          "<agent name>",
          `Parent agent ${agentId} is not registered: register without parentAgentId, or register the parent first`
        ),
      ];
    case "PRINCIPAL_AGENT_LIMIT":
      // `agentId` is the registered name: resuming an identity is not a new agent.
      return [
        getMyStateByNameAction(
          agentId,
          "This principal owns the most live agents it may: if this identity already has a record, read it and carry on with it instead of registering again"
        ),
        // `agent_manage` is not in the worker preset, so the way to it is `discover_tools`.
        discoverAction(
          "deregister agent",
          "Free a slot: find agent_manage deregister (pass dryRun: true first) and remove an agent this principal no longer needs; its spend still counts toward the principal's token ceiling"
        ),
      ];
    case "HIERARCHY_TOO_DEEP":
    case "TOO_MANY_SUBAGENTS":
      return [
        getMyStateAction(
          agentId,
          code === "TOO_MANY_SUBAGENTS"
            ? "This agent already has the maximum number of subagents: reuse one, or register the new agent without a parent"
            : "Subagents cannot nest deeper: register under a shallower parent, or without one"
        ),
      ];
    default:
      return [getMyStateAction(agentId, "The call was refused: see the agent's state and retry")];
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
            insightsTool,
            { action: "list", role: "worker", agentId: agent.id },
            "The budget is exhausted: a human must raise or reset it before the agent can claim work; the insight names who and how"
          ),
        ]
      : checkoutActions(agent.id, "The agent holds no task: claim the next one", undefined);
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
    const { review } = state;
    const waited =
      review?.waitingMinutes === undefined ? "" : ` (waiting ${review.waitingMinutes} min)`;
    return [
      nextAction(
        agentWorkTool,
        { action: "check_work_status", taskId: task.taskId },
        review?.overSla === true
          ? `Task ${task.taskId} has waited past the ${review.slaMinutes}-minute review SLA${waited}: check the PR and review state`
          : `Task ${task.taskId} is awaiting review${waited}: wait for the verdict, then check it`
      ),
      ...(review?.overSla === true
        ? [
            nextAction(
              agentWorkTool,
              { action: "withdraw_submission", agentId: agent.id, taskId: task.taskId },
              "No reviewer has picked it up: take the submission back to keep working on it, or leave it to be reviewed"
            ),
          ]
        : []),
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
