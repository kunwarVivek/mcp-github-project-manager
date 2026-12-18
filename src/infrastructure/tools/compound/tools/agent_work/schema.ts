import { z } from "zod";
import {
  AgentRoleSchema,
  AgentRuntimeSchema,
  AgentSchema,
  BudgetStatusSchema,
  CheckoutStrategySchema,
  TaskCheckoutResultSchema,
  WorkProductSchema,
} from "../../../../../domain/agent-orchestration-types";
import { actionOutcomeSchema } from "../../../../../domain/contract";
import {
  agentIdSchema,
  projectIdSchema,
  reviewerIdSchema,
  taskIdSchema,
} from "../../shared/agent-fields";
import { defineAction, defineSpecTool } from "../../shared/spec";

/** The `data` of an action whose payload is a loose record (message, warnings, report fields). */
const payload = z.record(z.string(), z.unknown());

const positiveIntSchema = z.number().int().positive();

const register = defineAction({
  name: "register",
  effect: "write",
  summary:
    "Register an agent in the registry and return its record (the id is used by every other action). An identity (name, runtime, owner login) that already has a record is resumed: the same record comes back with its budget, claims and task, and the response says `resumed`; a second live process using the identity is refused AGENT_KEY_IN_USE. Agent tools are single-repository: the registry, claims and budgets live on the configured repository and owner/repo are not accepted",
  input: z.strictObject({
    name: z.string().min(1, "Agent name is required"),
    role: AgentRoleSchema.default("engineer"),
    runtime: AgentRuntimeSchema.default("claude-code"),
    capabilities: z
      .array(z.string())
      .default([])
      .describe("Skills used by the skills_match strategy"),
    budgetTokens: z
      .number()
      .positive()
      .optional()
      .describe("Token budget of this agent (a subagent spends its root's)"),
    metadata: z.record(z.string(), z.unknown()).optional(),
    parentAgentId: z.string().optional().describe("Register as a subagent of this agent"),
  }),
  output: actionOutcomeSchema(AgentSchema),
});

const getMyState = defineAction({
  name: "get_my_state",
  effect: "read",
  summary:
    "Show one agent's record, held task (issue title, url, state), budget, heartbeat staleness, review wait and rework feedback, with the obvious next call; name the agent by agentId, or by name (and runtime) when the id was lost in a restart: exactly one of agentId and name",
  input: z.strictObject({
    agentId: agentIdSchema.optional().describe("The id register returned"),
    name: z
      .string()
      .min(1)
      .optional()
      .describe("The registered name, instead of agentId; resolves the caller's own agent"),
    runtime: AgentRuntimeSchema.optional().describe("With name: narrows to this runtime"),
    staleAfterMinutes: z
      .number()
      .positive()
      .default(30)
      .describe("Silence after which the agent counts as stale"),
  }),
  output: actionOutcomeSchema(
    z.object({
      agent: z.object({ id: z.string(), name: z.string(), status: z.string() }).passthrough(),
      task: z
        .object({ taskId: z.string(), issueNumber: z.number(), title: z.string() })
        .passthrough()
        .nullable(),
      budget: BudgetStatusSchema.nullable(),
      heartbeat: z.object({ isStale: z.boolean(), staleAfterMinutes: z.number() }).passthrough(),
      reworkFeedback: z.object({ body: z.string(), rejectedAt: z.string() }).optional(),
      caveats: z.array(z.string()),
    })
  ),
});

const checkoutTask = defineAction({
  name: "checkout_task",
  effect: "write",
  summary:
    "Claim the next task for an agent (by strategy, label, milestone or view) and return its issue, branch suggestion and any rework feedback",
  // The server's PROJECT_ID is applied by the service AFTER the agent is identified: an agent this
  // repository does not know is AGENT_NOT_FOUND, not PROJECT_REQUIRED.
  projectDefault: "service",
  input: z.strictObject({
    agentId: agentIdSchema,
    projectId: projectIdSchema
      .optional()
      .describe(
        "The project whose open items are the claiming pool (optional when the server has PROJECT_ID); omit to use the server's PROJECT_ID"
      ),
    view: z
      .string()
      .optional()
      .describe("Named project view that defines the claiming pool and its order"),
    strategy: CheckoutStrategySchema.default("highest_priority"),
    labels: z.array(z.string()).optional(),
    milestone: z.string().optional(),
    issueNumber: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "Claim exactly this issue instead of picking from the pool (assignment, or taking a rejected task back for rework)"
      ),
    skipBlocked: z
      .boolean()
      .optional()
      .describe(
        "Skip issues whose declared blockers are still open (default true); false claims blocked tasks"
      ),
    reviewQueue: z
      .boolean()
      .optional()
      .describe("Claim from the review queue instead of the unclaimed pool (reviewer agents)"),
  }),
  output: actionOutcomeSchema(TaskCheckoutResultSchema),
});

const releaseTask = defineAction({
  name: "release_task",
  effect: "write",
  summary: "Return a held task to the unclaimed pool and record why, so the next claimant sees it",
  input: z.strictObject({
    agentId: agentIdSchema,
    taskId: taskIdSchema,
    reason: z.string().optional(),
  }),
  output: actionOutcomeSchema(payload),
});

const completeTask = defineAction({
  name: "complete_task",
  effect: "write",
  summary:
    "Close a held task with a summary and clear its claim; optionally claim the next task. Refused with REVIEW_REQUIRED while the work-loop policy requires a review: submit_for_review, then a different agent approves",
  input: z.strictObject({
    agentId: agentIdSchema,
    taskId: taskIdSchema,
    summary: z.string().min(1, "Completion summary is required"),
    closeIssue: z.boolean().default(true),
    prNumber: z.number().int().positive().optional(),
    autoCheckoutNext: z.boolean().default(true),
    actualPoints: z
      .number()
      .positive()
      .optional()
      .describe(
        "What the task actually took, in the unit of the project's Estimate field; recorded against its Estimate to calibrate ai_plan capacity and composition"
      ),
  }),
  output: actionOutcomeSchema(payload),
});

const heartbeat = defineAction({
  name: "heartbeat",
  effect: "write",
  summary: "Report liveness and progress on the held task so it is not reclaimed as stale",
  input: z.strictObject({
    agentId: agentIdSchema,
    status: z
      .enum(["working", "blocked"])
      .describe(
        "working, or blocked (shown on the board; a working beat clears it). Hand work over with submit_for_review"
      ),
    taskId: taskIdSchema.optional().describe("Defaults to the task the agent holds"),
    progress: z.number().min(0).max(100).optional(),
    progressSummary: z.string().optional(),
    currentBranch: z.string().optional(),
    estimatedCompletionMinutes: z.number().positive().optional(),
    blockerDescription: z.string().optional(),
  }),
  output: actionOutcomeSchema(payload),
});

const checkWorkStatus = defineAction({
  name: "check_work_status",
  effect: "read",
  summary: "Show the PR state, review verdicts and required action for a task's work",
  input: z.strictObject({
    taskId: taskIdSchema,
    prNumber: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Defaults to the PR of the newest work product"),
  }),
  output: actionOutcomeSchema(payload),
});

const getTaskContext = defineAction({
  name: "get_task_context",
  effect: "read",
  summary:
    "Show a task's issue, parent, milestone, related issues, acceptance criteria and suggested branch",
  input: z.strictObject({
    taskId: taskIdSchema,
    agentId: agentIdSchema.optional(),
  }),
  output: actionOutcomeSchema(payload),
});

const submitWorkProduct = defineAction({
  name: "submit_work_product",
  effect: "write",
  summary:
    "Record a work product (branch, PR, files, test results) on a task's issue for review; only the agent holding the task may submit, and when the work-loop policy requires a linked PR it must name a PR that exists and closes the issue",
  input: z.strictObject({
    agentId: agentIdSchema,
    taskId: taskIdSchema,
    branch: z.string().optional(),
    prNumber: positiveIntSchema.optional(),
    noPrReason: z
      .string()
      .min(1)
      .optional()
      .describe("Why there is no PR; accepted only when the policy does not require a linked PR"),
    commitShas: z.array(z.string()).default([]),
    filesChanged: z.array(z.string()).default([]),
    testsPassed: z.number().nonnegative().optional(),
    testsFailed: z.number().nonnegative().optional(),
    testsTotal: z.number().nonnegative().optional(),
    summary: z.string().min(1),
  }),
  output: actionOutcomeSchema(WorkProductSchema),
});

const submitForReview = defineAction({
  name: "submit_for_review",
  effect: "write",
  summary:
    "Move a held task into the review queue; the submitter then waits for a verdict. When the work-loop policy requires a linked PR, the newest work product must name a PR that exists and closes the issue (PR_REQUIRED / PR_NOT_LINKED otherwise)",
  input: z.strictObject({
    agentId: agentIdSchema,
    taskId: taskIdSchema,
    summary: z.string().optional(),
  }),
  output: actionOutcomeSchema(payload),
});

const withdrawSubmission = defineAction({
  name: "withdraw_submission",
  effect: "write",
  summary:
    "Take a submitted task back out of the review queue: the agent is working again and holds the claim, e.g. to fix the work while no reviewer has picked it up; refused with NOT_TASK_OWNER, NOT_IN_REVIEW or CLAIM_HELD",
  input: z.strictObject({ taskId: taskIdSchema, agentId: agentIdSchema }),
  output: actionOutcomeSchema(payload),
});

const approveTask = defineAction({
  name: "approve_task",
  effect: "write",
  summary:
    "Approve a task awaiting review: close its issue and clear its claim (a reviewer cannot approve its own work)",
  input: z.strictObject({
    reviewerId: reviewerIdSchema,
    taskId: taskIdSchema,
    summary: z.string().optional(),
  }),
  output: actionOutcomeSchema(payload),
});

const rejectTask = defineAction({
  name: "reject_task",
  effect: "write",
  summary:
    "Reject a task awaiting review: record the feedback on the issue and return it to the pool for rework, held for its author for a while",
  input: z.strictObject({
    reviewerId: reviewerIdSchema,
    taskId: taskIdSchema,
    feedback: z
      .string()
      .min(1, "Feedback is required: it is what the author reads to do the rework"),
  }),
  output: actionOutcomeSchema(payload),
});

const validateWorkProduct = defineAction({
  name: "validate_work_product",
  effect: "read",
  summary:
    "Judge a task's newest work product (files, tests, summary) and recommend approve, reject or needs_work",
  input: z.strictObject({ taskId: taskIdSchema }),
  output: actionOutcomeSchema(payload),
});

const getHandoffContext = defineAction({
  name: "get_handoff_context",
  effect: "read",
  summary:
    "Show what an agent needs to continue a task: scope, acceptance criteria, parent's prior work, rejection feedback",
  input: z.strictObject({ taskId: taskIdSchema }),
  output: actionOutcomeSchema(payload),
});

export const agentWorkTool = defineSpecTool("agent_work", [
  register,
  getMyState,
  checkoutTask,
  releaseTask,
  completeTask,
  heartbeat,
  checkWorkStatus,
  getTaskContext,
  submitWorkProduct,
  submitForReview,
  withdrawSubmission,
  approveTask,
  rejectTask,
  validateWorkProduct,
  getHandoffContext,
] as const);

export const agentWorkSchema = agentWorkTool.schema;

export type AgentWorkArgs = z.infer<typeof agentWorkSchema>;
