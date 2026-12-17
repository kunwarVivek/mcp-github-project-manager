import { z } from "zod";
import { AGENT_HEALTH_STATES } from "../../../../../domain/agent-health";
import {
  AgentActivityEntrySchema,
  AgentOperationalStatusSchema,
  AgentRoleSchema,
  AgentSchema,
  BudgetResetPeriodSchema,
  BudgetStatusSchema,
  WorkProductSchema,
} from "../../../../../domain/agent-orchestration-types";
import { actionOutcomeSchema, listResultSchema } from "../../../../../domain/contract";
import {
  agentIdSchema,
  projectIdSchema,
  reviewerIdSchema,
  taskIdSchema,
} from "../../shared/agent-fields";
import { pagingInput } from "../../shared/contract";
import { defineAction, defineSpecTool } from "../../shared/spec";

const positiveIntSchema = z.number().int().positive();

const staleAfterMinutes = z
  .number()
  .positive()
  .default(30)
  .describe("Silence (minutes) after which an agent counts as stale");

/** No default: omitted, each agent is judged against its role's limit in the team policy. */
const roleAwareStaleAfterMinutes = z
  .number()
  .positive()
  .optional()
  .describe(
    "A flat silence limit (minutes) for every agent; omitted, each agent is judged against its role's limit in the team policy"
  );

const dryRun = (what: string) => z.boolean().optional().describe(`Preview ${what} without writing`);

/** The `data` of an action whose payload is a loose record (report, status, counts). */
const payload = z.record(z.string(), z.unknown());

/** What a reclaim sweep reports (`ReclaimResult`): on a dry run `reclaimed` is 0 and `details` lists the candidates. */
const reclaimResultSchema = z.object({
  reclaimed: z.number().int(),
  dryRun: z.boolean(),
  details: z.array(
    z.object({
      agentId: z.string(),
      taskId: z.string(),
      title: z.string().optional(),
      heartbeatAgeMinutes: z.number(),
      staleAfterMinutes: z.number(),
      lastProgress: z.number().optional(),
    })
  ),
  orphanClaimsFreed: z
    .number()
    .int()
    .describe("Claims whose holder no longer held them, freed (would be, on a dry run)"),
  deadSubmissionsFreed: z
    .number()
    .int()
    .describe(
      "Submissions awaiting review that can never be reviewed (issue closed or off every board), ended (would be, on a dry run); a task still in review on a board is never counted"
    ),
  failures: z.array(z.object({ agentId: z.string(), taskId: z.string(), reason: z.string() })),
});

const agentSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string(),
  runtime: z.string(),
  status: z.string(),
  taskId: z.string().optional(),
});

const activitySummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string(),
  status: z.string(),
  taskId: z.string().optional(),
  taskTitle: z.string().optional(),
  heartbeatAge: z.string().optional(),
  isStale: z.boolean(),
  budgetPercent: z.number().optional(),
  completedToday: z.number(),
});

const workProductSummarySchema = z.object({
  id: z.string(),
  agentId: z.string(),
  taskId: z.string(),
  summary: z.string(),
  branch: z.string().optional(),
  prNumber: z.number().optional(),
  filesChanged: z.number(),
  tests: z.string().optional(),
  submittedAt: z.string(),
});

const agentHealthSchema = z.object({
  state: z.enum(AGENT_HEALTH_STATES),
  silentMinutes: z.number().optional(),
  staleLimitMinutes: z.number(),
  holdsClaim: z.boolean(),
});

const swarmAgentSchema = z
  .object({ id: z.string(), name: z.string(), status: z.string() })
  .passthrough();

const listAgents = defineAction({
  name: "list",
  effect: "read",
  summary:
    "List registered agents, one page at a time (id, name, role, runtime, status, held task), optionally by role or status; agent tools are single-repository (the configured repository's registry), owner/repo are not accepted",
  input: z.strictObject({
    role: AgentRoleSchema.optional(),
    status: AgentOperationalStatusSchema.optional(),
    ...pagingInput({ defaultLimit: 30, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([agentSummarySchema, AgentSchema])),
});

const deregister = defineAction({
  name: "deregister",
  effect: "destructive",
  summary:
    "Remove an agent and its subagents from the registry; refused while a budget owner holds a claim or has an exhausted budget",
  input: z.strictObject({ agentId: agentIdSchema, dryRun: dryRun("the removal") }),
  output: actionOutcomeSchema(payload),
});

const getActivity = defineAction({
  name: "get_activity",
  effect: "read",
  summary:
    "List agent activity, one page at a time: current task, heartbeat age and staleness, budget, tasks completed today",
  input: z.strictObject({
    includeOffline: z.boolean().default(false),
    staleAfterMinutes,
    ...pagingInput({ defaultLimit: 30, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([activitySummarySchema, AgentActivityEntrySchema])),
});

const listWorkProducts = defineAction({
  name: "list_work_products",
  effect: "read",
  summary: "List the work products submitted for a task, newest first, one page at a time",
  input: z.strictObject({
    taskId: taskIdSchema,
    ...pagingInput({ defaultLimit: 20, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([workProductSummarySchema, WorkProductSchema])),
});

const getBudget = defineAction({
  name: "get_budget",
  effect: "read",
  summary:
    "Show an agent's token budget: total, used, remaining, warning and exhaustion (a subagent shows its root's), plus its health (the same verdict attention and get_swarm_status give)",
  input: z.strictObject({ agentId: agentIdSchema }),
  output: actionOutcomeSchema(BudgetStatusSchema.extend({ health: agentHealthSchema.optional() })),
});

const setBudget = defineAction({
  name: "set_budget",
  effect: "write",
  summary:
    "Set an agent's token budget; warning fraction, hard stop and reset period keep their value unless given",
  input: z.strictObject({
    agentId: agentIdSchema,
    totalTokens: z.number().positive(),
    warningFraction: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe("Warning threshold as a 0-1 fraction"),
    hardStop: z.boolean().optional().describe("Refuse checkouts once the budget is exhausted"),
    resetPeriod: BudgetResetPeriodSchema.optional(),
  }),
  output: actionOutcomeSchema(BudgetStatusSchema),
});

const reclaimStale = defineAction({
  name: "reclaim_stale",
  effect: "write",
  summary:
    "Free the task claims of agents silent past their stale limit (each role's limit in the team policy unless a flat staleAfterMinutes is given; agentIds and namePattern narrow the sweep; dryRun lists them first)",
  input: z.strictObject({
    staleAfterMinutes: roleAwareStaleAfterMinutes,
    agentIds: z
      .array(z.string().min(1))
      .min(1)
      .optional()
      .describe("Reclaim only from these agents"),
    namePattern: z
      .string()
      .min(1)
      .optional()
      .describe("Reclaim only from agents whose name contains this text (case-insensitive)"),
    dryRun: dryRun("the reclaim"),
  }),
  output: actionOutcomeSchema(reclaimResultSchema),
});

const recordUsage = defineAction({
  name: "record_usage",
  effect: "write",
  summary: "Add reported token usage to an agent's budget and return the new status",
  input: z.strictObject({
    agentId: agentIdSchema,
    tokensUsed: z.number().nonnegative("Token usage must be non-negative"),
  }),
  output: actionOutcomeSchema(BudgetStatusSchema),
});

const getMetrics = defineAction({
  name: "get_metrics",
  effect: "read",
  summary: "Show fleet metrics: agents by state, tasks in progress and completed, token spend",
  input: z.strictObject({ staleAfterMinutes: z.number().positive().optional() }),
  output: actionOutcomeSchema(payload),
});

const setupFields = defineAction({
  name: "setup_fields",
  effect: "write",
  summary:
    "Create the agent_* custom fields a project needs (idempotent) and report which were created",
  input: z.strictObject({ projectId: projectIdSchema }),
  output: actionOutcomeSchema(payload),
});

const assignTask = defineAction({
  name: "assign_task",
  effect: "write",
  summary: "Assign a specific task to an agent (a PM claim that bypasses the agent's own checkout)",
  input: z.strictObject({
    agentId: agentIdSchema,
    projectId: projectIdSchema,
    taskId: taskIdSchema,
    skipBlocked: z
      .boolean()
      .optional()
      .describe(
        "Default true: a task with an open blocker, or one that is not free on the board (in progress, in review, blocked, done), is refused. Pass false to assign a blocked task anyway"
      ),
  }),
  output: actionOutcomeSchema(payload),
});

const getSwarmStatus = defineAction({
  name: "get_swarm_status",
  effect: "read",
  summary:
    "Show fleet totals by health (exhausted, stale, blocked, working, idle, offline; each agent is in exactly one) and the agents one page at a time, most urgent first; the stale limit is each role's in the team policy unless a flat staleAfterMinutes is given",
  input: z.strictObject({
    staleAfterMinutes: roleAwareStaleAfterMinutes,
    ...pagingInput({ defaultLimit: 10, maxLimit: 100 }),
  }),
  output: actionOutcomeSchema(
    z.object({
      totalAgents: z.number(),
      exhausted: z.number(),
      stale: z.number(),
      blocked: z.number(),
      working: z.number(),
      idle: z.number(),
      offline: z.number(),
      agents: listResultSchema(swarmAgentSchema),
    })
  ),
});

const rebalanceWorkload = defineAction({
  name: "rebalance_workload",
  effect: "write",
  summary:
    "Reclaim stale claims, then hand the freed and unclaimed tasks to idle agents (dryRun previews both)",
  input: z.strictObject({
    projectId: projectIdSchema,
    staleAfterMinutes: roleAwareStaleAfterMinutes,
    maxAssignments: positiveIntSchema.optional(),
    agentIds: z.array(z.string()).optional().describe("Reassign only to these agents"),
    roleFilter: z.string().optional().describe("Reassign only to agents with this role"),
    dryRun: dryRun("the reclaim and the assignments"),
  }),
  output: actionOutcomeSchema(payload),
});

const decomposeTask = defineAction({
  name: "decompose_task",
  effect: "write",
  summary:
    "Split a task into sub-issues linked to it and added to the project; failed steps are listed per target",
  input: z.strictObject({
    projectId: projectIdSchema,
    taskId: taskIdSchema,
    subtasks: z
      .array(
        z.strictObject({
          title: z.string().min(1),
          description: z.string().min(1),
          acceptanceCriteria: z.string().optional(),
        })
      )
      .min(1)
      .describe("The pieces the task is split into"),
    dryRun: dryRun("the sub-issues"),
  }),
  output: actionOutcomeSchema(payload),
});

const smartAssign = defineAction({
  name: "smart_assign",
  effect: "write",
  summary:
    "Match idle agents to unclaimed tasks by score and claim them (dryRun plans without claiming)",
  input: z.strictObject({
    projectId: projectIdSchema,
    maxAssignments: positiveIntSchema.optional(),
    agentIds: z.array(z.string()).optional().describe("Assign only to these agents"),
    roleFilter: z.string().optional().describe("Assign only to agents with this role"),
    staleAfterMinutes: roleAwareStaleAfterMinutes,
    dryRun: dryRun("the assignments"),
  }),
  output: actionOutcomeSchema(payload),
});

const convergeProject = defineAction({
  name: "converge_project",
  effect: "write",
  summary:
    "Approve, reject or decompose every open task that carries a work product, reporting each failed step",
  input: z.strictObject({
    projectId: projectIdSchema,
    reviewerId: reviewerIdSchema
      .optional()
      .describe("Reviewer agent to attribute approve/reject lifecycle actions to"),
    dryRun: dryRun("what would be approved, rejected or decomposed"),
  }),
  output: actionOutcomeSchema(payload),
});

const convergeUntilDone = defineAction({
  name: "converge_until_done",
  effect: "read",
  summary:
    "Plan one convergence iteration: where every open issue stands and what to do next (call repeatedly until done)",
  input: z.strictObject({
    projectId: projectIdSchema,
    iteration: positiveIntSchema.default(1),
    maxIterations: positiveIntSchema.default(10),
  }),
  output: actionOutcomeSchema(payload),
});

const cleanupRegistry = defineAction({
  name: "cleanup_registry",
  effect: "destructive",
  summary:
    "Remove stale agents from the registry; never one that holds a claim or an exhausted budget (dryRun lists them first)",
  input: z.strictObject({ staleAfterMinutes, dryRun: dryRun("the removals") }),
  output: actionOutcomeSchema(payload),
});

const releaseClaim = defineAction({
  name: "release_claim",
  effect: "destructive",
  summary:
    "Free an orphan claim on a task: a registry claim or board claim whose holder no longer holds the task (deregistered, or a checkout that died half-way). Refuses a claim a registered agent still holds (that one is released by its holder or reclaimed when stale). dryRun lists what would be freed",
  input: z.strictObject({
    taskId: taskIdSchema,
    projectId: projectIdSchema
      .optional()
      .describe("Free the board claim on this project only (default: every board of the issue)"),
    dryRun: dryRun("the release"),
  }),
  output: actionOutcomeSchema(payload),
});

/** Rows per page of `attention`: the groups carry the bulk picture, rows the top of the queue. */
const attentionPaging = pagingInput({ defaultLimit: 3, maxLimit: 50 });

const attention = defineAction({
  name: "attention",
  effect: "read",
  summary:
    "Show which agents need a human or orchestrator now (budget exhausted, stale, blocked, budget warning, idle with work): one row per agent, most urgent first, paged (rows carry their own next calls only with view detail), plus one group per reason with its bulk next call, and the review queue",
  input: z.strictObject({
    projectId: projectIdSchema,
    limit: attentionPaging.limit,
    cursor: attentionPaging.cursor,
    view: attentionPaging.view,
  }),
  output: z
    .object({
      swarm: z
        .object({
          fleet: z.record(z.string(), z.number()),
          groups: z.array(z.unknown()),
          attention: listResultSchema(z.unknown()),
        })
        .passthrough(),
    })
    .passthrough(),
});

const fleetBudget = defineAction({
  name: "fleet_budget",
  effect: "read",
  summary: "Show token burn per budget owner across the fleet, most urgent first",
  input: z.strictObject({ projectId: projectIdSchema }),
  output: z
    .object({ fleet: z.object({ owners: z.array(z.unknown()) }).passthrough() })
    .passthrough(),
});

const delegateToCopilot = defineAction({
  name: "delegate_to_copilot",
  effect: "write",
  summary:
    "Assign an issue to the GitHub Copilot coding agent and claim it in the pool for agent copilot-<taskId>; on an issue already delegated, record Copilot's PR and move the task (ready PR to review, merged to done, closed back to the pool). Needs COPILOT_AGENT_ENABLED, a Copilot plan and a user token",
  input: z.strictObject({
    taskId: taskIdSchema,
    projectId: projectIdSchema
      .optional()
      .describe("Project whose board holds the issue (narrows the claim lookup)"),
    baseRef: z.string().min(1).optional().describe("Branch Copilot branches from"),
    customInstructions: z.string().min(1).optional().describe("Extra instructions for Copilot"),
    dryRun: dryRun("the claim and the assignment (still checks that Copilot is assignable)"),
  }),
  output: actionOutcomeSchema(payload),
});

const copilotStatus = defineAction({
  name: "copilot_status",
  effect: "read",
  summary:
    "Show where an issue stands with the Copilot coding agent: assigned, working, ready for review, merged or closed, the linked PR, and the task change a sync would make",
  input: z.strictObject({ taskId: taskIdSchema }),
  output: actionOutcomeSchema(payload),
});

export const agentManageTool = defineSpecTool("agent_manage", [
  listAgents,
  deregister,
  getActivity,
  listWorkProducts,
  getBudget,
  setBudget,
  reclaimStale,
  recordUsage,
  getMetrics,
  setupFields,
  assignTask,
  getSwarmStatus,
  rebalanceWorkload,
  decomposeTask,
  smartAssign,
  convergeProject,
  convergeUntilDone,
  cleanupRegistry,
  releaseClaim,
  attention,
  fleetBudget,
  delegateToCopilot,
  copilotStatus,
] as const);

export const agentManageSchema = agentManageTool.schema;

export type AgentManageArgs = z.infer<typeof agentManageSchema>;
