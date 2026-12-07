/**
 * MCP tool definitions and executors for agent orchestration.
 *
 * Provides 12 tools that enable Claude Code / Codex subagents to:
 * - Register/deregister themselves in the agent registry
 * - Check out, release, and complete tasks from GitHub Projects
 * - Send heartbeats and report progress
 * - Submit work products with test results
 * - View agent activity and manage token budgets
 */

import { z } from "zod";
import type { WorkProduct } from "../../domain/agent-orchestration-types";
import {
  AgentActivityEntrySchema,
  AgentMetricsSchema,
  AgentSchema,
  AgentTaskContextSchema,
  BudgetStatusSchema,
  TaskCheckoutResultSchema,
  WorkProductSchema,
} from "../../domain/agent-orchestration-types";
import { mapErrorToMCPError } from "../../services/utils/ErrorMapper";
import { WorkProductStore } from "../agent/WorkProductStore";
import type { OctokitInstance } from "../github/types";
import { ANNOTATION_PATTERNS } from "./annotations/tool-annotations";
import type {
  AgentHeartbeatArgs,
  ApproveTaskArgs,
  CheckoutTaskArgs,
  CheckWorkStatusArgs,
  CompleteTaskArgs,
  DeregisterAgentArgs,
  GetAgentActivityArgs,
  GetAgentMetricsArgs,
  GetBudgetStatusArgs,
  GetTaskContextArgs,
  ListAgentsArgs,
  ReclaimStaleTasksArgs,
  RecordUsageArgs,
  RegisterAgentArgs,
  RejectTaskArgs,
  ReleaseTaskArgs,
  SetAgentBudgetArgs,
  SetupAgentFieldsArgs,
  SubmitForReviewArgs,
  SubmitWorkProductArgs,
} from "./schemas/agent-orchestration-schemas";
import {
  agentHeartbeatSchema,
  approveTaskSchema,
  checkoutTaskSchema,
  checkWorkStatusSchema,
  completeTaskSchema,
  deregisterAgentSchema,
  getAgentActivitySchema,
  getAgentMetricsSchema,
  getBudgetStatusSchema,
  getTaskContextSchema,
  listAgentsSchema,
  reclaimStaleTasksSchema,
  recordUsageSchema,
  registerAgentSchema,
  rejectTaskSchema,
  releaseTaskSchema,
  setAgentBudgetSchema,
  setupAgentFieldsSchema,
  submitForReviewSchema,
  submitWorkProductSchema,
} from "./schemas/agent-orchestration-schemas";
import { SuccessOutputSchema } from "./schemas/project-schemas";
import type { ToolDefinition, ToolSchema } from "./ToolValidator";
import { createGitHubFactory } from "./tool-factory";

// ============================================================================
// Output Schemas
// ============================================================================

const AgentOutputSchema = AgentSchema;

const AgentListOutputSchema = z.object({
  agents: z.array(AgentSchema),
  total: z.number(),
});

const DeregisterOutputSchema = z.object({
  success: z.boolean(),
  agentId: z.string(),
  message: z.string(),
});

const AgentActivityOutputSchema = z.object({
  agents: z.array(AgentActivityEntrySchema),
  total: z.number(),
  timestamp: z.string(),
});

// ============================================================================
// Tool Definitions — Agent Registration
// ============================================================================

export const registerAgentTool: ToolDefinition<
  RegisterAgentArgs,
  z.infer<typeof AgentOutputSchema>
> = {
  name: "register_agent",
  title: "Register Agent",
  description:
    "Register a new AI agent in the orchestration registry. " +
    "Use this when an agent starts up and wants to participate in task assignment. " +
    "Returns the registered agent record with a unique ID.",
  schema: registerAgentSchema as unknown as ToolSchema<RegisterAgentArgs>,
  outputSchema: AgentOutputSchema,
  annotations: ANNOTATION_PATTERNS.create,
  examples: [
    {
      name: "Register a Claude Code engineer",
      description: "Register a new agent with engineering capabilities",
      args: {
        name: "claude-eng-1",
        role: "engineer",
        runtime: "claude-code",
        capabilities: ["typescript", "react", "testing"],
      },
    },
  ],
};

export const listAgentsTool: ToolDefinition<
  ListAgentsArgs,
  z.infer<typeof AgentListOutputSchema>
> = {
  name: "list_agents",
  title: "List Agents",
  description:
    "List all registered agents, optionally filtered by role or status. " +
    "Use this to see which agents are available, working, or blocked.",
  schema: listAgentsSchema as unknown as ToolSchema<ListAgentsArgs>,
  outputSchema: AgentListOutputSchema,
  annotations: ANNOTATION_PATTERNS.readOnly,
  examples: [
    {
      name: "List all idle engineers",
      description: "Find agents ready for new tasks",
      args: { role: "engineer", status: "idle" },
    },
  ],
};

export const deregisterAgentTool: ToolDefinition<
  DeregisterAgentArgs,
  z.infer<typeof DeregisterOutputSchema>
> = {
  name: "deregister_agent",
  title: "Deregister Agent",
  description:
    "Remove an agent from the orchestration registry. " +
    "Use this when an agent is shutting down or no longer participating. " +
    "The agent must not have an active task.",
  schema: deregisterAgentSchema as unknown as ToolSchema<DeregisterAgentArgs>,
  outputSchema: DeregisterOutputSchema,
  annotations: ANNOTATION_PATTERNS.delete,
  examples: [
    {
      name: "Deregister an agent",
      description: "Remove an agent from the registry",
      args: { agentId: "agent-abc123" },
    },
  ],
};

// ============================================================================
// Tool Definitions — Task Lifecycle
// ============================================================================

export const checkoutTaskTool: ToolDefinition<
  CheckoutTaskArgs,
  z.infer<typeof TaskCheckoutResultSchema>
> = {
  name: "checkout_task",
  title: "Checkout Task",
  description:
    "Claim the next available task for an agent. " +
    "Uses the specified strategy (priority, age, skills, or milestone deadline) to select. " +
    "The task is assigned to the agent and marked in-progress. " +
    "Returns issue details, suggested branch name, and context.",
  schema: checkoutTaskSchema as unknown as ToolSchema<CheckoutTaskArgs>,
  outputSchema: TaskCheckoutResultSchema,
  annotations: ANNOTATION_PATTERNS.updateNonIdempotent,
  examples: [
    {
      name: "Checkout highest priority task",
      description: "Claim the most urgent available task",
      args: { agentId: "agent-abc123", strategy: "highest_priority" },
    },
  ],
};

export const releaseTaskTool: ToolDefinition<
  ReleaseTaskArgs,
  z.infer<typeof SuccessOutputSchema>
> = {
  name: "release_task",
  title: "Release Task",
  description:
    "Release a previously checked-out task back to the pool. " +
    "Use this when the agent cannot complete the task (blocked, wrong skills, etc). " +
    "The task becomes available for other agents to claim.",
  schema: releaseTaskSchema as unknown as ToolSchema<ReleaseTaskArgs>,
  outputSchema: SuccessOutputSchema,
  annotations: ANNOTATION_PATTERNS.updateIdempotent,
  examples: [
    {
      name: "Release a blocked task",
      description: "Return a task to the unclaimed pool",
      args: { agentId: "agent-abc123", taskId: "42", reason: "Missing API credentials" },
    },
  ],
};

export const completeTaskTool: ToolDefinition<
  CompleteTaskArgs,
  z.infer<typeof SuccessOutputSchema>
> = {
  name: "complete_task",
  title: "Complete Task",
  description:
    "Mark a checked-out task as completed. " +
    "Use this after submitting a work product and getting approval. " +
    "Provide a summary of what was done.",
  schema: completeTaskSchema as unknown as ToolSchema<CompleteTaskArgs>,
  outputSchema: SuccessOutputSchema,
  annotations: ANNOTATION_PATTERNS.updateIdempotent,
  examples: [
    {
      name: "Complete a task",
      description: "Mark a task as done with a summary",
      args: {
        agentId: "agent-abc123",
        taskId: "42",
        summary: "Implemented login form with validation and tests",
        closeIssue: true,
        autoCheckoutNext: true,
      },
    },
  ],
};

// ============================================================================
// Tool Definitions — Task Context
// ============================================================================

export const getTaskContextTool: ToolDefinition<
  GetTaskContextArgs,
  z.infer<typeof AgentTaskContextSchema>
> = {
  name: "get_task_context",
  title: "Get Task Context",
  description:
    "Get enriched context for a task/issue. " +
    "Returns issue details, parent issue, milestone, related issues, " +
    "acceptance criteria, coding standards, and suggested branch name. " +
    "Use this to understand the full scope before starting work.",
  schema: getTaskContextSchema as unknown as ToolSchema<GetTaskContextArgs>,
  outputSchema: AgentTaskContextSchema,
  annotations: ANNOTATION_PATTERNS.readOnly,
  examples: [
    {
      name: "Get context for issue #42",
      description: "Retrieve full context for a task",
      args: { issueNumber: 42 },
    },
  ],
};

// ============================================================================
// Tool Definitions — Heartbeat
// ============================================================================

export const agentHeartbeatTool: ToolDefinition<
  AgentHeartbeatArgs,
  z.infer<typeof SuccessOutputSchema>
> = {
  name: "agent_heartbeat",
  title: "Agent Heartbeat",
  description:
    "Send a heartbeat to report agent liveness and progress. " +
    "Agents should send heartbeats periodically while working. " +
    "Include progress percentage, current branch, and blocker info if applicable. " +
    "Stale agents (no heartbeat for 30 min) may have tasks reclaimed.",
  schema: agentHeartbeatSchema as unknown as ToolSchema<AgentHeartbeatArgs>,
  outputSchema: SuccessOutputSchema,
  annotations: ANNOTATION_PATTERNS.updateIdempotent,
  examples: [
    {
      name: "Report progress",
      description: "Send a heartbeat with 60% progress",
      args: {
        agentId: "agent-abc123",
        status: "working",
        taskId: "42",
        progress: 60,
        progressSummary: "Tests passing, working on edge cases",
        currentBranch: "feat/login-form",
      },
    },
  ],
};

// ============================================================================
// Tool Definitions — Work Product
// ============================================================================

export const submitWorkProductTool: ToolDefinition<
  SubmitWorkProductArgs,
  z.infer<typeof WorkProductSchema>
> = {
  name: "submit_work_product",
  title: "Submit Work Product",
  description:
    "Submit a work product (code changes) for a task. " +
    "Include branch name, PR number, changed files, and test results. " +
    "The work product is recorded on the issue for review.",
  schema: submitWorkProductSchema as unknown as ToolSchema<SubmitWorkProductArgs>,
  outputSchema: WorkProductSchema,
  annotations: ANNOTATION_PATTERNS.updateNonIdempotent,
  examples: [
    {
      name: "Submit a PR",
      description: "Submit work product with PR and test results",
      args: {
        agentId: "agent-abc123",
        taskId: "42",
        issueNumber: 42,
        branch: "feat/login-form",
        prNumber: 99,
        commitShas: ["abc1234"],
        filesChanged: ["src/Login.tsx", "src/Login.test.tsx"],
        testsPassed: 12,
        testsFailed: 0,
        testsTotal: 12,
        summary: "Added login form with email/password validation",
      },
    },
  ],
};

// ============================================================================
// Tool Definitions — Activity & Budget
// ============================================================================

export const getAgentActivityTool: ToolDefinition<
  GetAgentActivityArgs,
  z.infer<typeof AgentActivityOutputSchema>
> = {
  name: "get_agent_activity",
  title: "Get Agent Activity",
  description:
    "Get an activity dashboard showing all agents and their current state. " +
    "Shows each agent's current task, progress, heartbeat status, and budget. " +
    "Use includeOffline to also show agents that have gone offline.",
  schema: getAgentActivitySchema as unknown as ToolSchema<GetAgentActivityArgs>,
  outputSchema: AgentActivityOutputSchema,
  annotations: ANNOTATION_PATTERNS.readOnly,
  examples: [
    {
      name: "Get activity dashboard",
      description: "Show all active agents and their tasks",
      args: { includeOffline: false, staleAfterMinutes: 30 },
    },
  ],
};

export const getBudgetStatusTool: ToolDefinition<
  GetBudgetStatusArgs,
  z.infer<typeof BudgetStatusSchema>
> = {
  name: "get_budget_status",
  title: "Get Budget Status",
  description:
    "Get the token budget status for an agent. " +
    "Returns total, used, and remaining tokens plus warning/exhaustion flags. " +
    "Agents should check this periodically to avoid budget overruns.",
  schema: getBudgetStatusSchema as unknown as ToolSchema<GetBudgetStatusArgs>,
  outputSchema: BudgetStatusSchema,
  annotations: ANNOTATION_PATTERNS.readOnly,
  examples: [
    {
      name: "Check budget",
      description: "Get token budget status for an agent",
      args: { agentId: "agent-abc123" },
    },
  ],
};

export const setAgentBudgetTool: ToolDefinition<
  SetAgentBudgetArgs,
  z.infer<typeof BudgetStatusSchema>
> = {
  name: "set_agent_budget",
  title: "Set Agent Budget",
  description:
    "Set or update the token budget for an agent. " +
    "Configure total tokens, warning fraction (0-1), hard stop behavior, and reset period. " +
    "Use this to control agent spending and prevent runaway costs.",
  schema: setAgentBudgetSchema as unknown as ToolSchema<SetAgentBudgetArgs>,
  outputSchema: BudgetStatusSchema,
  annotations: ANNOTATION_PATTERNS.updateIdempotent,
  examples: [
    {
      name: "Set 500K token budget",
      description: "Configure a daily budget with 80% warning",
      args: {
        agentId: "agent-abc123",
        totalTokens: 500000,
        warningFraction: 0.8,
        hardStop: true,
        resetPeriod: "daily",
      },
    },
  ],
};

// ============================================================================
// Tool Definitions — Work Status
// ============================================================================

const CheckWorkStatusOutputSchema = z.object({
  taskId: z.string(),
  prState: z.enum(["open", "closed", "merged", "draft", "none"]).optional(),
  reviewStatus: z.enum(["approved", "changes_requested", "pending", "none"]).optional(),
  reviewComments: z
    .array(
      z.object({
        author: z.string(),
        state: z.string(),
        body: z.string(),
      })
    )
    .optional(),
  actionRequired: z.string().optional(),
});

export const checkWorkStatusTool: ToolDefinition<
  CheckWorkStatusArgs,
  z.infer<typeof CheckWorkStatusOutputSchema>
> = {
  name: "check_work_status",
  title: "Check Work Status",
  description:
    "Check the status of an agent's submitted work — PR state, review status, " +
    "and any action required. Use this after submitting a work product to see " +
    "if the PR has been approved, changes were requested, or it was merged. " +
    "If no prNumber is provided, checks the WorkProductStore for the task's issue.",
  schema: checkWorkStatusSchema as unknown as ToolSchema<CheckWorkStatusArgs>,
  outputSchema: CheckWorkStatusOutputSchema,
  annotations: ANNOTATION_PATTERNS.readOnly,
  examples: [
    {
      name: "Check PR review status",
      description: "Check if a PR has been reviewed and approved",
      args: {
        taskId: "42",
        prNumber: 99,
      },
    },
  ],
};

// ============================================================================
// Tool Definitions — Reclaim, Usage, Review, Metrics
// ============================================================================

const ReclaimStaleOutputSchema = z.object({
  reclaimed: z.number(),
  dryRun: z.boolean(),
  details: z.array(
    z.object({
      agentId: z.string(),
      taskId: z.string(),
      title: z.string().optional(),
      heartbeatAgeMinutes: z.number(),
      lastProgress: z.number().optional(),
    })
  ),
});

export const reclaimStaleTasksTool: ToolDefinition<
  ReclaimStaleTasksArgs,
  z.infer<typeof ReclaimStaleOutputSchema>
> = {
  name: "reclaim_stale_tasks",
  title: "Reclaim Stale Tasks",
  description:
    "Reclaim tasks from agents whose heartbeat has gone stale. " +
    "Tasks are returned to the unclaimed pool and the agents are marked offline. " +
    "Use this to recover work from crashed or hung agents.",
  schema: reclaimStaleTasksSchema as unknown as ToolSchema<ReclaimStaleTasksArgs>,
  outputSchema: ReclaimStaleOutputSchema,
  annotations: ANNOTATION_PATTERNS.updateNonIdempotent,
  examples: [
    {
      name: "Reclaim tasks stale for 30+ minutes",
      description: "Recover tasks from stale agents",
      args: { staleAfterMinutes: 30 },
    },
  ],
};

export const recordUsageTool: ToolDefinition<
  RecordUsageArgs,
  z.infer<typeof BudgetStatusSchema>
> = {
  name: "record_usage",
  title: "Record Token Usage",
  description:
    "Record token usage for an agent's budget. " +
    "Agents should call this periodically to report token spend so budgets " +
    "are enforced and hard stops trigger before runaway costs.",
  schema: recordUsageSchema as unknown as ToolSchema<RecordUsageArgs>,
  outputSchema: BudgetStatusSchema,
  annotations: ANNOTATION_PATTERNS.updateIdempotent,
  examples: [
    {
      name: "Report 12,000 tokens used",
      description: "Record token usage against an agent budget",
      args: { agentId: "agent-abc123", tokensUsed: 12000 },
    },
  ],
};

export const submitForReviewTool: ToolDefinition<
  SubmitForReviewArgs,
  z.infer<typeof SuccessOutputSchema>
> = {
  name: "submit_for_review",
  title: "Submit Task for Review",
  description:
    "Submit a checked-out task for review. " +
    "The issue moves to the review queue (agent_status = review) and the agent " +
    "enters needs_review status. Reviewer agents can then claim it from the queue.",
  schema: submitForReviewSchema as unknown as ToolSchema<SubmitForReviewArgs>,
  outputSchema: SuccessOutputSchema,
  annotations: ANNOTATION_PATTERNS.updateNonIdempotent,
  examples: [
    {
      name: "Submit work for review",
      description: "Move a task into the review queue",
      args: { agentId: "agent-abc123", taskId: "42", summary: "Implemented login form" },
    },
  ],
};

export const approveTaskTool: ToolDefinition<
  ApproveTaskArgs,
  z.infer<typeof SuccessOutputSchema>
> = {
  name: "approve_task",
  title: "Approve Task",
  description:
    "Approve a task from the review queue. " +
    "The issue is marked completed and closed. Use this after reviewing an agent's work product.",
  schema: approveTaskSchema as unknown as ToolSchema<ApproveTaskArgs>,
  outputSchema: SuccessOutputSchema,
  annotations: ANNOTATION_PATTERNS.updateIdempotent,
  examples: [
    {
      name: "Approve reviewed work",
      description: "Complete a task after review",
      args: { reviewerId: "agent-reviewer-1", taskId: "42", summary: "LGTM" },
    },
  ],
};

export const rejectTaskTool: ToolDefinition<RejectTaskArgs, z.infer<typeof SuccessOutputSchema>> = {
  name: "reject_task",
  title: "Reject Task",
  description:
    "Reject a task from the review queue. " +
    "The issue returns to the unclaimed pool with the reviewer's feedback recorded " +
    "as a comment, so another agent can pick it up with the feedback in context.",
  schema: rejectTaskSchema as unknown as ToolSchema<RejectTaskArgs>,
  outputSchema: SuccessOutputSchema,
  annotations: ANNOTATION_PATTERNS.updateNonIdempotent,
  examples: [
    {
      name: "Reject with feedback",
      description: "Return a task to the pool with feedback",
      args: {
        reviewerId: "agent-reviewer-1",
        taskId: "42",
        feedback: "Missing test coverage",
      },
    },
  ],
};

const AgentMetricsOutputSchema = AgentMetricsSchema;

const SetupAgentFieldsOutputSchema = z.object({
  created: z.array(z.string()),
  existing: z.array(z.string()),
});

export const setupAgentFieldsTool: ToolDefinition<
  SetupAgentFieldsArgs,
  z.infer<typeof SetupAgentFieldsOutputSchema>
> = {
  name: "setup_agent_fields",
  title: "Set Up Agent Fields",
  description:
    "Idempotently create the GitHub Project custom fields required for agent " +
    "orchestration (agent_claimed_by, agent_claimed_at, agent_status, " +
    "agent_work_branch, agent_pr_number). Existing fields are left untouched. " +
    "Call this once per project before the first checkout_task.",
  schema: setupAgentFieldsSchema as unknown as ToolSchema<SetupAgentFieldsArgs>,
  outputSchema: SetupAgentFieldsOutputSchema,
  annotations: ANNOTATION_PATTERNS.updateIdempotent,
  examples: [
    {
      name: "Provision agent fields",
      description: "Ensure agent orchestration fields exist on a project",
      args: { projectId: "PVT_kwDOLhQ7gc4AOEbH" },
    },
  ],
};

export const getAgentMetricsTool: ToolDefinition<
  GetAgentMetricsArgs,
  z.infer<typeof AgentMetricsOutputSchema>
> = {
  name: "get_agent_metrics",
  title: "Get Agent Metrics",
  description:
    "Get orchestration metrics across all agents: throughput, cycle time, " +
    "budget burn, and staleness. Returns aggregate totals plus a per-agent breakdown. " +
    "Use this to monitor the health and productivity of the agent swarm.",
  schema: getAgentMetricsSchema as unknown as ToolSchema<GetAgentMetricsArgs>,
  outputSchema: AgentMetricsOutputSchema,
  annotations: ANNOTATION_PATTERNS.readOnly,
  examples: [
    {
      name: "Get swarm metrics",
      description: "Show aggregate and per-agent metrics",
      args: { staleAfterMinutes: 30 },
    },
  ],
};

// ============================================================================
// Executor Functions
// ============================================================================

/** How many reviews to request per page. The REST API serves at most 100. */
const REVIEWS_PER_PAGE = 100;

/**
 * A pull request review as the REST API returns it (snake_case wire shape),
 * reduced to the fields this tool reads. Distinct from the domain
 * `PullRequestReview`, which is the normalized entity form.
 */
interface RestPullRequestReview {
  id: number;
  user?: { login?: string | null } | null;
  body?: string | null;
  state: string;
  submitted_at?: string | null;
}

/**
 * Fetch every review of a pull request.
 *
 * `pulls.listReviews` serves 30 reviews per page by default and the endpoint
 * has no cursor, so a pull request with more reviews than a single page holds
 * silently loses the rest - and with them the review that decides its
 * outcome. The endpoint paginates with `per_page` and `page`; a page that
 * comes back shorter than requested is the last one.
 */
async function fetchPullRequestReviews(
  octokit: OctokitInstance,
  owner: string,
  repo: string,
  pullNumber: number
): Promise<RestPullRequestReview[]> {
  const reviews: RestPullRequestReview[] = [];
  let page = 1;

  while (true) {
    const { data } = await octokit.rest.pulls.listReviews({
      owner,
      repo,
      pull_number: pullNumber,
      per_page: REVIEWS_PER_PAGE,
      page,
    });

    reviews.push(...data);

    if (data.length < REVIEWS_PER_PAGE) break;
    page++;
  }

  return reviews;
}

/**
 * Is `candidate` a more recent review than `current`?
 *
 * A review carries `submitted_at` once it is submitted; a draft review (state
 * PENDING) has none and never displaces a submitted review.
 */
function isNewerReview(candidate: RestPullRequestReview, current: RestPullRequestReview): boolean {
  const candidateTime = candidate.submitted_at ? Date.parse(candidate.submitted_at) : NaN;
  const currentTime = current.submitted_at ? Date.parse(current.submitted_at) : NaN;

  if (!Number.isNaN(candidateTime) && !Number.isNaN(currentTime)) {
    return candidateTime > currentTime;
  }
  if (!Number.isNaN(candidateTime)) return true;
  if (!Number.isNaN(currentTime)) return false;
  // Neither carries a timestamp: the API returns reviews oldest first, so the
  // one seen later is the newer one.
  return true;
}

/**
 * Keep the newest review of every author.
 *
 * The REST API returns the reviews of a pull request oldest first, so the last
 * review of an author is the newest one - but the choice is made on
 * `submitted_at`, so it does not depend on the ordering alone. A review that
 * carries a state but no body (a comment-only review) states no decision and
 * is skipped, so it cannot mask an approval.
 */
function selectLatestReviews(reviews: RestPullRequestReview[]): Map<string, RestPullRequestReview> {
  const latest = new Map<string, RestPullRequestReview>();

  for (const review of reviews) {
    if (review.state === "COMMENTED" && !review.body) continue;

    const author = review.user?.login ?? "unknown";
    const current = latest.get(author);
    if (!current || isNewerReview(review, current)) {
      latest.set(author, review);
    }
  }

  return latest;
}

/**
 * Execute the check_work_status tool.
 * Checks PR state and review status for a task's work product.
 */
export async function executeCheckWorkStatus(args: CheckWorkStatusArgs): Promise<{
  content: Array<{ type: "text"; text: string }>;
  structuredContent: {
    taskId: string;
    prNumber?: number;
    prState?: string;
    reviewStatus?: string;
    reviewComments?: Array<{ author: string; state: string; body: string }>;
    actionRequired?: string;
  };
}> {
  try {
    const factory = createGitHubFactory();
    const octokit = factory.getOctokit();
    const config = factory.getConfig();

    let prNumber = args.prNumber;

    // If no prNumber provided, look it up from the WorkProductStore
    if (!prNumber) {
      const issueNumber = parseInt(args.taskId, 10);
      if (!Number.isNaN(issueNumber)) {
        const wpStore = new WorkProductStore(factory);
        const products = await wpStore.listForIssue(issueNumber);
        const latest = [...products].reverse().find((p: WorkProduct) => p.prNumber != null);
        prNumber = latest?.prNumber;
      }
    }

    if (!prNumber) {
      return {
        content: [{ type: "text", text: `No PR found for task ${args.taskId}` }],
        structuredContent: {
          taskId: args.taskId,
          prState: "none",
          reviewStatus: "none",
          actionRequired:
            "No PR associated with this task. Submit a work product with a PR number first.",
        },
      };
    }

    // Fetch PR details
    const { data: pr } = await octokit.rest.pulls.get({
      owner: config.owner,
      repo: config.repo,
      pull_number: prNumber,
    });

    // Fetch reviews (paginated: the REST endpoint serves 30 per page by default)
    const reviews = await fetchPullRequestReviews(octokit, config.owner, config.repo, prNumber);

    // Determine PR state
    let prState: string;
    if (pr.merged) {
      prState = "merged";
    } else if (pr.draft) {
      prState = "draft";
    } else {
      prState = pr.state; // 'open' | 'closed'
    }

    // Determine review status from the latest substantive review per reviewer
    const reviewMap = selectLatestReviews(reviews);

    let reviewStatus = "pending";
    const hasApproval = [...reviewMap.values()].some((r) => r.state === "APPROVED");
    const hasChangesRequested = [...reviewMap.values()].some(
      (r) => r.state === "CHANGES_REQUESTED"
    );

    if (hasChangesRequested) {
      reviewStatus = "changes_requested";
    } else if (hasApproval) {
      reviewStatus = "approved";
    }

    const reviewComments = [...reviewMap.entries()].map(([author, r]) => ({
      author,
      state: r.state,
      body: r.body ?? "",
    }));

    // Determine action required
    let actionRequired: string | undefined;
    if (prState === "merged") {
      actionRequired = "PR merged. Complete the task.";
    } else if (reviewStatus === "changes_requested") {
      actionRequired = "Address review feedback and push updates.";
    } else if (reviewStatus === "approved") {
      actionRequired = "PR approved. Ready to merge and complete the task.";
    } else if (prState === "draft") {
      actionRequired = "Mark PR as ready for review.";
    } else {
      actionRequired = "Waiting for review.";
    }

    const summary = `PR #${prNumber}: ${prState}, review: ${reviewStatus}`;

    return {
      content: [{ type: "text", text: summary }],
      structuredContent: {
        taskId: args.taskId,
        prNumber,
        prState,
        reviewStatus,
        reviewComments,
        actionRequired,
      },
    };
  } catch (error) {
    throw mapErrorToMCPError(error);
  }
}
