import type {
  Agent,
  AgentActivityEntry,
  BudgetStatus,
  WorkProduct,
} from "../../../../../domain/agent-orchestration-types";
import {
  type ActionFailure,
  type ActionOutcome,
  failedOutcome,
  type NextAction,
  okOutcome,
} from "../../../../../domain/contract";
import { countOf, plural } from "../../../../../domain/text";
import { AgentAssignmentService } from "../../../../../services/agent/AgentAssignmentService";
import { AgentBudgetService } from "../../../../../services/agent/AgentBudgetService";
import { AgentContextService } from "../../../../../services/agent/AgentContextService";
import { AgentMetricsService } from "../../../../../services/agent/AgentMetricsService";
import type { SwarmAgentStatus } from "../../../../../services/agent/AgentQueryService";
import { AgentRegistrationService } from "../../../../../services/agent/AgentRegistrationService";
import {
  AgentRegistryCleanupService,
  restIssueStates,
} from "../../../../../services/agent/AgentRegistryCleanupService";
import { createConvergeEffects } from "../../../../../services/agent/ConvergenceEffects";
import { ProjectConvergenceService } from "../../../../../services/agent/ProjectConvergenceService";
import { TaskCheckoutService } from "../../../../../services/agent/TaskCheckoutService";
import {
  type DecomposeEffects,
  TaskDecompositionService,
} from "../../../../../services/agent/TaskDecompositionService";
import { WorkProductService } from "../../../../../services/agent/WorkProductService";
import type { AgentStore } from "../../../../agent/AgentStore";
import { ProjectFieldSetup } from "../../../../agent/ProjectFieldSetup";
import { WorkProductStore } from "../../../../agent/WorkProductStore";
import {
  getAgentQueryService,
  getCopilotWorkerService,
  getSharedAgentStore,
} from "../../../shared-services";
import { executeAddSubIssue } from "../../../sub-issue-tools";
import { createGitHubFactory } from "../../../tool-factory";
import { nextAction, projectList } from "../../shared/contract";
import { unknownAction } from "../../shared/errors";
import { getBriefService, getPMS } from "../../shared/services";
import { getMyStateAction, recoveryActions } from "../agent_work/next-actions";
import { lazyOpsPolicy } from "../agent_work/ops-policy";
import { agentWorkTool } from "../agent_work/schema";
import { type AgentManageArgs, agentManageTool } from "./schema";

const agentSummary = (agent: Agent) => ({
  id: agent.id,
  name: agent.name,
  role: agent.role,
  runtime: agent.runtime,
  status: agent.status,
  ...(agent.currentTaskId ? { taskId: agent.currentTaskId } : {}),
});

const activitySummary = (entry: AgentActivityEntry) => ({
  id: entry.agent.id,
  name: entry.agent.name,
  role: entry.agent.role,
  status: entry.agent.status,
  ...(entry.currentTask
    ? { taskId: entry.currentTask.issueId, taskTitle: entry.currentTask.title }
    : {}),
  ...(entry.heartbeatAge ? { heartbeatAge: entry.heartbeatAge } : {}),
  isStale: entry.isStale,
  ...(entry.budgetStatus ? { budgetPercent: entry.budgetStatus.usagePercent } : {}),
  completedToday: entry.completedToday,
});

const workProductSummary = (product: WorkProduct) => ({
  id: product.id,
  agentId: product.agentId,
  taskId: product.taskId,
  summary: product.summary,
  ...(product.branch ? { branch: product.branch } : {}),
  ...(product.prNumber !== undefined ? { prNumber: product.prNumber } : {}),
  filesChanged: product.filesChanged.length,
  ...(product.testResults
    ? { tests: `${product.testResults.passed} passed, ${product.testResults.failed} failed` }
    : {}),
  submittedAt: product.submittedAt,
});

const swarmSummary = (agent: SwarmAgentStatus) => ({
  id: agent.id,
  name: agent.name,
  role: agent.role,
  status: agent.status,
  ...(agent.currentTask ? { taskId: agent.currentTask.id } : {}),
  heartbeatAge: agent.heartbeatAge,
  isStale: agent.isStale,
  isBlocked: agent.isBlocked,
  ...(agent.budget ? { budgetPercent: agent.budget.usagePercent } : {}),
});

/** Ok when nothing failed; otherwise `ok:false` with the code and one failure per failed target. */
function reportOutcome<T>(
  data: T,
  failures: ActionFailure[],
  partialCode: string,
  nextActions: NextAction[]
): ActionOutcome<T> {
  return failures.length === 0
    ? okOutcome(data, { nextActions })
    : failedOutcome(partialCode, { data, failures, nextActions });
}

/** The lifecycle service on the shared registry, under the team's work-loop and stale policy. */
function checkoutService(factory: ReturnType<typeof createGitHubFactory>, store: AgentStore) {
  return new TaskCheckoutService(
    factory,
    store,
    new AgentContextService(factory),
    undefined,
    undefined,
    undefined,
    undefined,
    lazyOpsPolicy
  );
}

const agentNotFound = (agentId: string): ActionOutcome =>
  failedOutcome("AGENT_NOT_FOUND", { data: { message: `Agent not found: ${agentId}` } });

/** The writes of a decomposition, on the configured repository. */
function decomposeEffects(): DecomposeEffects {
  const factory = createGitHubFactory();
  const { owner, repo } = factory.getConfig();
  const octokit = factory.getOctokit();
  return {
    getParent: async (issue_number) => {
      const { data } = await octokit.rest.issues.get({ owner, repo, issue_number });
      return {
        title: data.title,
        labels: data.labels
          .map((l) => (typeof l === "string" ? l : l.name))
          .filter((l): l is string => Boolean(l)),
      };
    },
    createSubIssue: async ({ title, body, labels }) => {
      const { data } = await octokit.rest.issues.create({ owner, repo, title, body, labels });
      return { number: data.number, title: data.title, nodeId: data.node_id };
    },
    linkSubIssue: async (parentIssueNumber, subIssueNumber) => {
      await executeAddSubIssue({
        owner,
        repo,
        parentIssueNumber,
        subIssueNumber,
        replaceParent: false,
      });
    },
    addToProject: async (projectId, contentId) => {
      await getPMS().linking.addProjectItem({ projectId, contentId, contentType: "issue" });
    },
    commentOnParent: async (issue_number, body) => {
      await octokit.rest.issues.createComment({ owner, repo, issue_number, body });
    },
  };
}

export async function executeAgentManage(args: AgentManageArgs): Promise<unknown> {
  switch (args.action) {
    case "list": {
      const page = await getAgentQueryService().listAgentsPage(args);
      return projectList(page, args.view, agentSummary);
    }

    case "deregister": {
      const result = await new AgentRegistrationService(getSharedAgentStore()).deregister(
        args.agentId,
        { dryRun: args.dryRun }
      );
      if (result.ok) {
        return okOutcome(result, {
          nextActions: result.dryRun
            ? [
                nextAction(
                  agentManageTool,
                  { action: "deregister", agentId: args.agentId },
                  `Remove the ${countOf(result.removed.length, "agent record")} listed`
                ),
              ]
            : [nextAction(agentManageTool, { action: "list" }, "Confirm the registry")],
        });
      }
      return failedOutcome(result.code, {
        data: { message: result.message },
        failures: result.blockers.map((b) => ({ target: b.agentId, reason: b.reason })),
        nextActions:
          result.code === "AGENT_HOLDS_CLAIM"
            ? [getMyStateAction(args.agentId, "See the held task, then release or complete it")]
            : result.code === "BUDGET_EXHAUSTED"
              ? [
                  nextAction(
                    agentManageTool,
                    { action: "get_budget", agentId: args.agentId },
                    "Inspect the exhausted budget before deciding to raise it"
                  ),
                ]
              : [],
      });
    }

    case "get_activity": {
      const page = await getAgentQueryService().activityPage(args);
      return projectList(page, args.view, activitySummary);
    }

    case "list_work_products": {
      const page = await getAgentQueryService().listWorkProductsPage({
        issueNumber: Number(args.taskId),
        limit: args.limit,
        cursor: args.cursor,
      });
      return projectList(page, args.view, workProductSummary);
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

    case "get_budget": {
      const store = getSharedAgentStore();
      if (!(await store.getAgent(args.agentId))) return agentNotFound(args.agentId);
      return okOutcome<BudgetStatus>(
        await new AgentBudgetService(store).getBudgetStatus(args.agentId)
      );
    }

    case "set_budget": {
      const store = getSharedAgentStore();
      if (!(await store.getAgent(args.agentId))) return agentNotFound(args.agentId);
      const status = await new AgentBudgetService(store).setBudget(
        args.agentId,
        args.totalTokens,
        args.warningFraction,
        args.resetPeriod,
        args.hardStop
      );
      return okOutcome(status, {
        nextActions: [
          nextAction(
            agentManageTool,
            { action: "get_budget", agentId: args.agentId },
            "Confirm the new budget"
          ),
        ],
      });
    }

    case "record_usage": {
      const store = getSharedAgentStore();
      const agent = await store.getAgent(args.agentId);
      if (!agent) return agentNotFound(args.agentId);
      const status = await new AgentBudgetService(store).recordReportedUsage(
        args.agentId,
        args.tokensUsed
      );
      return okOutcome(status, {
        nextActions:
          status.isExhausted && agent.currentTaskId
            ? [
                nextAction(
                  agentWorkTool,
                  {
                    action: "release_task",
                    agentId: args.agentId,
                    taskId: agent.currentTaskId,
                    reason: "Budget exhausted",
                  },
                  "The budget is exhausted: stop work and give the task back"
                ),
              ]
            : [],
      });
    }

    case "get_metrics": {
      const factory = createGitHubFactory();
      const store = getSharedAgentStore();
      const metrics = await new AgentMetricsService(
        factory,
        store,
        new WorkProductStore(factory)
      ).getMetrics(args.staleAfterMinutes);
      return okOutcome(metrics);
    }

    case "reclaim_stale": {
      const factory = createGitHubFactory();
      const result = await checkoutService(factory, getSharedAgentStore()).reclaimStaleTasks(
        args.staleAfterMinutes,
        { dryRun: args.dryRun, agentIds: args.agentIds }
      );
      return reportOutcome(
        result,
        result.failures.map((f) => ({ target: `${f.agentId}/${f.taskId}`, reason: f.reason })),
        "RECLAIM_PARTIAL",
        result.dryRun && result.details.length > 0
          ? [
              nextAction(
                agentManageTool,
                {
                  action: "reclaim_stale",
                  ...(args.staleAfterMinutes ? { staleAfterMinutes: args.staleAfterMinutes } : {}),
                  ...(args.agentIds ? { agentIds: args.agentIds } : {}),
                },
                `Free the ${countOf(result.details.length, "stale claim")} listed`
              ),
            ]
          : []
      );
    }

    case "setup_fields": {
      const result = await new ProjectFieldSetup(createGitHubFactory()).ensureFields(
        args.projectId
      );
      return okOutcome(result);
    }

    case "assign_task": {
      const factory = createGitHubFactory();
      const result = await checkoutService(factory, getSharedAgentStore()).checkoutTask(
        args.agentId,
        {
          projectId: args.projectId,
          issueNumber: Number(args.taskId),
          skipBlocked: args.skipBlocked,
        }
      );
      return result.success
        ? okOutcome(result, {
            nextActions: [
              getMyStateAction(
                args.agentId,
                `Confirm ${args.agentId} now holds task ${args.taskId}`
              ),
            ],
          })
        : failedOutcome(result.code ?? "REFUSED", { data: result });
    }

    case "get_swarm_status": {
      const status = await getAgentQueryService().swarmStatus(args);
      return okOutcome(
        { ...status, agents: projectList(status.agents, args.view, swarmSummary) },
        {
          nextActions:
            status.stale > 0
              ? [
                  nextAction(
                    agentManageTool,
                    {
                      action: "reclaim_stale",
                      staleAfterMinutes: args.staleAfterMinutes,
                      dryRun: true,
                    },
                    `${countOf(status.stale, "stale agent")}: preview which claims would be freed`
                  ),
                ]
              : [],
        }
      );
    }

    case "rebalance_workload": {
      const factory = createGitHubFactory();
      const store = getSharedAgentStore();
      const checkout = checkoutService(factory, store);
      const result = await new AgentAssignmentService(
        factory,
        store,
        new AgentBudgetService(store),
        checkout,
        lazyOpsPolicy
      ).rebalance(args);
      return reportOutcome(
        result,
        [
          ...result.stageErrors.map((e) => ({ target: e.stage, reason: e.error })),
          ...result.skippedAgents
            .filter((s) => s.reason === "checkout_failed")
            .map((s) => ({ target: s.agentId, reason: s.detail })),
        ],
        "REBALANCE_PARTIAL",
        result.dryRun
          ? [
              nextAction(
                agentManageTool,
                {
                  action: "rebalance_workload",
                  projectId: args.projectId,
                  staleAfterMinutes: args.staleAfterMinutes,
                  ...(args.maxAssignments ? { maxAssignments: args.maxAssignments } : {}),
                  ...(args.agentIds ? { agentIds: args.agentIds } : {}),
                  ...(args.roleFilter ? { roleFilter: args.roleFilter } : {}),
                },
                "Apply the previewed reclaim and assignments"
              ),
            ]
          : []
      );
    }

    case "smart_assign": {
      const factory = createGitHubFactory();
      const store = getSharedAgentStore();
      const checkout = checkoutService(factory, store);
      const result = await new AgentAssignmentService(
        factory,
        store,
        new AgentBudgetService(store),
        checkout,
        lazyOpsPolicy
      ).smartAssign(args);
      return reportOutcome(
        result,
        result.skippedAgents
          .filter((s) => s.reason === "checkout_failed")
          .map((s) => ({ target: s.agentId, reason: s.detail })),
        "ASSIGN_PARTIAL",
        result.dryRun && result.assignments.length > 0
          ? [
              nextAction(
                agentManageTool,
                {
                  action: "smart_assign",
                  projectId: args.projectId,
                  staleAfterMinutes: args.staleAfterMinutes,
                  ...(args.maxAssignments ? { maxAssignments: args.maxAssignments } : {}),
                  ...(args.agentIds ? { agentIds: args.agentIds } : {}),
                  ...(args.roleFilter ? { roleFilter: args.roleFilter } : {}),
                },
                `Claim the ${countOf(result.assignments.length, "planned assignment")}`
              ),
            ]
          : []
      );
    }

    case "decompose_task": {
      const result = await new TaskDecompositionService(decomposeEffects()).decompose({
        parentIssue: Number(args.taskId),
        projectId: args.projectId,
        subtasks: args.subtasks,
        dryRun: args.dryRun,
      });
      return reportOutcome(
        result,
        result.failures,
        "DECOMPOSE_PARTIAL",
        result.dryRun
          ? [
              nextAction(
                agentManageTool,
                {
                  action: "decompose_task",
                  projectId: args.projectId,
                  taskId: args.taskId,
                  subtasks: args.subtasks,
                },
                `Create the ${countOf(result.planned.length, "planned sub-issue")}`
              ),
            ]
          : []
      );
    }

    case "converge_project": {
      const factory = createGitHubFactory();
      const store = getSharedAgentStore();
      const effects = createConvergeEffects({
        factory,
        store,
        checkoutService: checkoutService(factory, store),
        reviewerId: args.reviewerId,
        addToProject: async (projectId, contentId) => {
          await getPMS().linking.addProjectItem({ projectId, contentId, contentType: "issue" });
        },
      });
      const report = await new ProjectConvergenceService(
        factory,
        new WorkProductStore(factory)
      ).convergeProject({ projectId: args.projectId, dryRun: args.dryRun }, effects);
      return reportOutcome(
        report,
        report.errors.map((e) => ({
          target: e.issue !== undefined ? `#${e.issue}` : e.step,
          reason: `${e.step}: ${e.message}`,
        })),
        "CONVERGE_PARTIAL",
        [
          nextAction(
            agentManageTool,
            { action: "converge_until_done", projectId: args.projectId },
            "Check how far the project is from done"
          ),
        ]
      );
    }

    case "converge_until_done": {
      if (args.iteration > args.maxIterations) {
        return okOutcome({
          done: true,
          reason: "Max iterations reached",
          iteration: args.iteration,
        });
      }
      const factory = createGitHubFactory();
      const plan = await new ProjectConvergenceService(
        factory,
        new WorkProductStore(factory)
      ).planIteration(args.projectId, args.iteration, args.maxIterations);
      const next: NextAction[] = [];
      if (!plan.done) {
        if ((plan.progress?.unclaimed ?? 0) > 0) {
          next.push(
            nextAction(
              agentManageTool,
              { action: "smart_assign", projectId: args.projectId, dryRun: true },
              `${countOf(plan.progress?.unclaimed ?? 0, "unclaimed task")} ${plural(plan.progress?.unclaimed ?? 0, "is", "are")} ready: preview who would take them`
            )
          );
        }
        if ((plan.progress?.withWorkProduct ?? 0) > 0) {
          next.push(
            nextAction(
              agentManageTool,
              { action: "converge_project", projectId: args.projectId, dryRun: true },
              `${countOf(plan.progress?.withWorkProduct ?? 0, "task")} ${plural(plan.progress?.withWorkProduct ?? 0, "carries", "carry")} a work product: preview the verdicts`
            )
          );
        }
        if (args.iteration < args.maxIterations) {
          next.push(
            nextAction(
              agentManageTool,
              {
                action: "converge_until_done",
                projectId: args.projectId,
                iteration: args.iteration + 1,
                maxIterations: args.maxIterations,
              },
              "Plan the next iteration once these are done"
            )
          );
        }
      }
      return okOutcome(plan, { nextActions: next });
    }

    case "cleanup_registry": {
      const result = await new AgentRegistryCleanupService(
        getSharedAgentStore(),
        restIssueStates(createGitHubFactory())
      ).cleanup({
        staleAfterMinutes: args.staleAfterMinutes,
        dryRun: args.dryRun,
      });
      return reportOutcome(
        result,
        result.failed.map((f) => ({ target: f.id, reason: f.error })),
        "CLEANUP_PARTIAL",
        result.dryRun && result.wouldRemove > 0
          ? [
              nextAction(
                agentManageTool,
                { action: "cleanup_registry", staleAfterMinutes: args.staleAfterMinutes },
                `Remove the ${countOf(result.wouldRemove, "stale registry record")} listed`
              ),
            ]
          : []
      );
    }

    case "release_claim": {
      const result = await checkoutService(
        createGitHubFactory(),
        getSharedAgentStore()
      ).releaseOrphanClaim(args.taskId, { projectId: args.projectId, dryRun: args.dryRun });
      if (!result.success && result.code === "CLAIM_HELD") {
        return failedOutcome(result.code, { data: result });
      }
      return reportOutcome(
        result,
        result.failures,
        "RELEASE_CLAIM_PARTIAL",
        result.dryRun && result.released.length > 0
          ? [
              nextAction(
                agentManageTool,
                {
                  action: "release_claim",
                  taskId: args.taskId,
                  ...(args.projectId ? { projectId: args.projectId } : {}),
                },
                `Free the ${countOf(result.released.length, "orphan claim")} listed`
              ),
            ]
          : []
      );
    }

    case "attention":
      return getBriefService().swarmAttention(args.projectId);

    case "fleet_budget":
      return getBriefService().fleetBudget(args.projectId);

    case "delegate_to_copilot": {
      const result = await getCopilotWorkerService().delegate(Number(args.taskId), {
        projectId: args.projectId,
        baseRef: args.baseRef,
        customInstructions: args.customInstructions,
        dryRun: args.dryRun,
      });
      if (!result.ok) {
        return failedOutcome(result.code, {
          data: { message: result.message },
          failures: result.failures,
        });
      }
      const nextActions = result.dryRun
        ? [
            nextAction(
              agentManageTool,
              {
                action: "delegate_to_copilot",
                taskId: args.taskId,
                ...(args.projectId ? { projectId: args.projectId } : {}),
              },
              `Claim #${args.taskId} and assign it to Copilot`
            ),
          ]
        : [
            nextAction(
              agentManageTool,
              { action: "copilot_status", taskId: args.taskId },
              "Check Copilot's progress on the task"
            ),
          ];
      return reportOutcome(
        result,
        result.sync?.failures ?? [],
        "COPILOT_SYNC_PARTIAL",
        nextActions
      );
    }

    case "copilot_status": {
      const result = await getCopilotWorkerService().status(Number(args.taskId));
      if (!result.ok) {
        return failedOutcome(result.code, { data: { message: result.message } });
      }
      return okOutcome(result.status, {
        nextActions: result.status.pendingTransition
          ? [
              nextAction(
                agentManageTool,
                { action: "delegate_to_copilot", taskId: args.taskId },
                `Sync: record Copilot's PR and ${
                  result.status.pendingTransition === "submit_for_review"
                    ? "move the task to review"
                    : result.status.pendingTransition === "complete"
                      ? "complete the task"
                      : "release the task back to the pool"
                }`
              ),
            ]
          : [],
      });
    }

    default:
      return unknownAction("agent_manage", (args as { action: string }).action);
  }
}
