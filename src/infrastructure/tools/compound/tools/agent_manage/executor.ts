import { AGENT_FIELDS, type BudgetStatus } from "../../../../../domain/agent-orchestration-types";
import { AgentAssignmentService } from "../../../../../services/agent/AgentAssignmentService";
import { AgentBudgetService } from "../../../../../services/agent/AgentBudgetService";
import { AgentContextService } from "../../../../../services/agent/AgentContextService";
import { AgentHeartbeatResolver } from "../../../../../services/agent/AgentHeartbeatResolver";
import { AgentRegistryCleanupService } from "../../../../../services/agent/AgentRegistryCleanupService";
import { isAgentStale, staleThresholdMs } from "../../../../../services/agent/AgentStaleness";
import {
  type ConvergeEffects,
  ProjectConvergenceService,
} from "../../../../../services/agent/ProjectConvergenceService";
import { TaskCheckoutService } from "../../../../../services/agent/TaskCheckoutService";
import { AgentNotFoundError, type AgentStore } from "../../../../agent/AgentStore";
import { ItemHeartbeatStore } from "../../../../agent/ItemHeartbeatStore";
import { ProjectFieldSetup } from "../../../../agent/ProjectFieldSetup";
import { WorkProductStore } from "../../../../agent/WorkProductStore";
import type { GitHubRepositoryFactory } from "../../../../github/GitHubRepositoryFactory";
import { projectFieldUnionSelection } from "../../../../github/project-field-fragments";
import { Logger } from "../../../../logger";
import {
  executeDeregisterAgent,
  executeGetAgentActivity,
  executeGetAgentMetrics,
  executeGetBudgetStatus,
  executeListAgents,
  executeReclaimStaleTasks,
  executeRecordUsage,
  executeSetAgentBudget,
  executeSubmitWorkProduct,
} from "../../../agent-orchestration-tools";
import { getSharedAgentStore } from "../../../shared-services";
import { executeAddSubIssue } from "../../../sub-issue-tools";
import { createGitHubFactory } from "../../../tool-factory";
import { unknownAction } from "../../shared/errors";
import { route, withoutAction } from "../../shared/routing";
import { getPMS } from "../../shared/services";
import type { AgentManageArgs } from "./schema";

const logger = Logger.getInstance();

const CLEAR_CONVERGENCE_FIELD = `
  mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!) {
    clearProjectV2ItemFieldValue(input: {
      projectId: $projectId, itemId: $itemId, fieldId: $fieldId
    }) { projectV2Item { id } }
  }
`;

const UPDATE_CONVERGENCE_STATUS_FIELD = `
  mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $value: String!) {
    updateProjectV2ItemFieldValue(input: {
      projectId: $projectId,
      itemId: $itemId,
      fieldId: $fieldId,
      value: { singleSelectOptionId: $value }
    }) { projectV2Item { id } }
  }
`;

const LIST_CONVERGENCE_FIELDS = `
  query($projectId: ID!) {
    node(id: $projectId) {
      ... on ProjectV2 {
        fields(first: 100) {
          nodes {
            ${projectFieldUnionSelection({ singleSelect: "options { id name }" })}
          }
        }
      }
    }
  }
`;

interface ConvergenceFieldNode {
  id: string;
  name: string;
  options?: Array<{ id: string; name: string }>;
}

interface ConvergenceFieldsResponse {
  node: { fields: { nodes: ConvergenceFieldNode[] } } | null;
}

async function releaseConvergedTaskOwner(store: AgentStore, taskId: string): Promise<void> {
  const agents = await store.listAgents();
  const owner = agents.find((agent) => agent.currentTaskId === taskId);
  if (!owner) return;

  try {
    await store.updateAgent(owner.id, (fresh) =>
      // The owner may have moved on since the listing; only release the task it still holds.
      fresh.currentTaskId === taskId
        ? { ...fresh, currentTaskId: undefined, currentTaskTitle: undefined, status: "idle" }
        : fresh
    );
  } catch (error) {
    // An owner deregistered meanwhile no longer holds anything to release.
    if (!(error instanceof AgentNotFoundError)) throw error;
  }
}

async function clearConvergedProjectState(
  factory: GitHubRepositoryFactory,
  issueNumber: number,
  newStatus: "unclaimed" | "completed"
): Promise<void> {
  const config = factory.getConfig();
  const itemResp = await factory.graphql<{
    repository: {
      issue: { projectItems: { nodes: Array<{ id: string; project: { id: string } }> } } | null;
    };
  }>(
    `query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        issue(number: $number) { projectItems(first: 5) { nodes { id project { id } } } }
      }
    }`,
    { owner: config.owner, repo: config.repo, number: issueNumber }
  );

  const item = itemResp.repository.issue?.projectItems.nodes[0];
  if (!item) return;

  const fieldsResp = await factory.graphql<ConvergenceFieldsResponse>(LIST_CONVERGENCE_FIELDS, {
    projectId: item.project.id,
  });
  const fields = new Map((fieldsResp.node?.fields.nodes ?? []).map((field) => [field.name, field]));

  for (const fieldName of [
    AGENT_FIELDS.CLAIMED_BY,
    AGENT_FIELDS.CLAIMED_AT,
    AGENT_FIELDS.HEARTBEAT_AT,
    AGENT_FIELDS.PROGRESS,
  ]) {
    const field = fields.get(fieldName);
    if (!field) continue;
    await factory.graphql(CLEAR_CONVERGENCE_FIELD, {
      projectId: item.project.id,
      itemId: item.id,
      fieldId: field.id,
    });
  }

  const statusField = fields.get(AGENT_FIELDS.STATUS);
  const statusOption = statusField?.options?.find((option) => option.name === newStatus);
  if (statusField && statusOption) {
    await factory.graphql(UPDATE_CONVERGENCE_STATUS_FIELD, {
      projectId: item.project.id,
      itemId: item.id,
      fieldId: statusField.id,
      value: statusOption.id,
    });
  }
}

async function settleConvergedTask(params: {
  factory: GitHubRepositoryFactory;
  store: AgentStore;
  checkoutService: TaskCheckoutService;
  reviewerId?: string;
  issueNumber: number;
  approved: boolean;
  summary?: string;
  feedback?: string;
  fallback: () => Promise<void>;
}): Promise<void> {
  const taskId = String(params.issueNumber);

  if (params.reviewerId) {
    try {
      const result = params.approved
        ? await params.checkoutService.approveTask(params.reviewerId, taskId, params.summary)
        : await params.checkoutService.rejectTask(params.reviewerId, taskId, params.feedback);
      if (result.success) return;
      logger.warn(`converge: lifecycle ${params.approved ? "approve" : "reject"} failed`, {
        taskId,
        message: result.message,
      });
    } catch (error) {
      logger.warn(`converge: lifecycle ${params.approved ? "approve" : "reject"} threw`, {
        taskId,
        error,
      });
    }
  }

  await releaseConvergedTaskOwner(params.store, taskId);
  await clearConvergedProjectState(
    params.factory,
    params.issueNumber,
    params.approved ? "completed" : "unclaimed"
  ).catch((error) => {
    logger.warn(`converge: failed to clear project state for issue #${params.issueNumber}`, error);
  });
  await params.fallback();
}

export async function executeAgentManage(args: AgentManageArgs): Promise<unknown> {
  const originalAction = args.action;
  switch (args.action) {
    case "list":
      return route(executeListAgents, withoutAction(args));
    case "deregister":
      return route(executeDeregisterAgent, withoutAction(args));
    case "get_activity":
      return route(executeGetAgentActivity, withoutAction(args));
    case "submit_work_product":
      return route(executeSubmitWorkProduct, withoutAction(args));
    case "get_budget":
      return route(executeGetBudgetStatus, withoutAction(args));
    case "set_budget": {
      const budgetArgs = withoutAction(args);
      return route(executeSetAgentBudget, {
        ...budgetArgs,
        warningFraction: budgetArgs.warningFraction ?? 0.8,
      });
    }
    case "record_usage":
      return route(executeRecordUsage, withoutAction(args));
    case "get_metrics":
      return route(executeGetAgentMetrics, withoutAction(args));
    case "reclaim_stale":
      return route(executeReclaimStaleTasks, withoutAction(args));
    case "setup_fields": {
      const factory = createGitHubFactory();
      const setup = new ProjectFieldSetup(factory);
      return setup.ensureFields(args.projectId);
    }

    // ── PM coordination ──────────────────────────────────────────

    case "assign_task": {
      // PM explicitly assigns a task to an agent (bypasses self-service checkout)
      const factory = createGitHubFactory();
      const store = getSharedAgentStore();
      const contextService = new AgentContextService(factory);
      const service = new TaskCheckoutService(factory, store, contextService);
      const result = await service.checkoutTask(args.agentId, {
        projectId: args.projectId,
        issueNumber: args.issueNumber,
      });
      return result;
    }

    case "get_swarm_status": {
      // Dashboard: all agents, their tasks, heartbeats, budgets, blocked/stale detection
      const factory = createGitHubFactory();
      const store = getSharedAgentStore();
      const budgetService = new AgentBudgetService(store);
      const agents = await store.listAgents();
      const now = Date.now();
      const staleThreshold = staleThresholdMs(args.staleAfterMinutes);
      // Working agents beat onto their claimed item, idle ones into the registry.
      const heartbeats = await new AgentHeartbeatResolver(new ItemHeartbeatStore(factory)).resolve(
        agents
      );

      const agentStatuses = await Promise.all(
        agents.map(async (agent) => {
          const latestHeartbeat = heartbeats.get(agent.id)?.lastHeartbeat;
          const lastHb = latestHeartbeat ? new Date(latestHeartbeat).getTime() : 0;
          const isStale = isAgentStale(agent, now, staleThreshold, latestHeartbeat);
          const isBlocked = agent.status === "blocked";
          let budget: BudgetStatus | undefined;
          try {
            budget = await budgetService.getBudgetStatus(agent.id);
          } catch (err) {
            logger.debug("Budget fetch failed for agent", { agentId: agent.id, error: err });
          }

          return {
            id: agent.id,
            name: agent.name,
            role: agent.role,
            status: agent.status,
            currentTask: agent.currentTaskId
              ? { id: agent.currentTaskId, title: agent.currentTaskTitle }
              : null,
            lastHeartbeat: latestHeartbeat,
            heartbeatAge: lastHb ? `${Math.round((now - lastHb) / 60000)}m ago` : "never",
            isStale,
            isBlocked,
            budget: budget
              ? {
                  usagePercent: budget.usagePercent,
                  isWarning: budget.isWarning,
                  isExhausted: budget.isExhausted,
                }
              : null,
          };
        })
      );

      return {
        totalAgents: agents.length,
        working: agentStatuses.filter((a) => a.status === "working").length,
        idle: agentStatuses.filter((a) => a.status === "idle").length,
        blocked: agentStatuses.filter((a) => a.isBlocked).length,
        stale: agentStatuses.filter((a) => a.isStale).length,
        exhausted: agentStatuses.filter((a) => a.budget?.isExhausted).length,
        agents: agentStatuses,
      };
    }

    case "rebalance_workload": {
      const factory = createGitHubFactory();
      const store = getSharedAgentStore();
      const checkout = new TaskCheckoutService(factory, store, new AgentContextService(factory));
      const projectId = args.projectId;
      if (!projectId) return { success: false, message: "projectId is required" };
      return new AgentAssignmentService(
        factory,
        store,
        new AgentBudgetService(store),
        checkout
      ).rebalance({
        projectId,
        staleAfterMinutes: args.staleAfterMinutes,
        agentIds: args.agentIds,
        roleFilter: args.roleFilter,
        maxAssignments: args.maxAssignments,
        dryRun: args.dryRun,
      });
    }

    case "smart_assign": {
      const factory = createGitHubFactory();
      const store = getSharedAgentStore();
      const checkout = new TaskCheckoutService(factory, store, new AgentContextService(factory));
      if (!args.projectId) return { success: false, message: "projectId is required" };
      return new AgentAssignmentService(
        factory,
        store,
        new AgentBudgetService(store),
        checkout
      ).smartAssign({
        projectId: args.projectId,
        agentIds: args.agentIds,
        roleFilter: args.roleFilter,
        maxAssignments: args.maxAssignments,
        staleAfterMinutes: args.staleAfterMinutes,
        dryRun: args.dryRun,
      });
    }

    case "decompose_task": {
      // PM splits a rejected task into smaller sub-issues, links each to
      // the parent via GitHub's native sub-issue relationship, and adds
      // them to the project.
      const factory = createGitHubFactory();
      const config = factory.getConfig();
      const octokit = factory.getOctokit();
      const issueNumber = args.issueNumber;
      const subtaskDefs = args.subtasks;
      const projectId = args.projectId;

      if (!issueNumber || !subtaskDefs?.length) {
        return { success: false, message: "issueNumber and subtasks[] are required" };
      }

      // Read parent issue for context
      const { data: parent } = await octokit.rest.issues.get({
        owner: config.owner,
        repo: config.repo,
        issue_number: issueNumber,
      });

      // Create sub-issues, link each to the parent, and add to the project
      const created: Array<{ number: number; title: string; linkedAsSubIssue: boolean }> = [];
      for (const sub of subtaskDefs) {
        const body = [
          sub.description,
          "",
          `**Parent task:** #${issueNumber} — ${parent.title}`,
          "",
          sub.acceptanceCriteria
            ? `### Acceptance Criteria\n\n- [ ] ${sub.acceptanceCriteria}`
            : "",
          "",
          `---`,
          `*Decomposed from #${issueNumber} by PM after review rejection.*`,
        ]
          .filter((l) => l !== undefined)
          .join("\n");

        const { data: newIssue } = await octokit.rest.issues.create({
          owner: config.owner,
          repo: config.repo,
          title: sub.title,
          body,
          labels: parent.labels
            .map((l) => (typeof l === "string" ? l : l.name))
            .filter((l): l is string => Boolean(l)),
        });

        // Link as a real GitHub sub-issue of the parent (non-fatal — some
        // plans/repos don't have the sub-issues API enabled).
        let linkedAsSubIssue = false;
        try {
          await executeAddSubIssue({
            owner: config.owner,
            repo: config.repo,
            parentIssueNumber: issueNumber,
            subIssueNumber: newIssue.number,
            replaceParent: false,
          });
          linkedAsSubIssue = true;
        } catch {
          /* non-fatal — issue is still created and comment-linked below */
        }

        created.push({ number: newIssue.number, title: newIssue.title, linkedAsSubIssue });

        // Add to project if projectId provided
        if (projectId) {
          try {
            const svc = getPMS();
            await svc.linking.addProjectItem({
              projectId,
              contentId: newIssue.node_id,
              contentType: "issue",
            });
          } catch {
            /* non-fatal */
          }
        }
      }

      // Comment on parent
      const subtaskList = created.map((s) => `- #${s.number} ${s.title}`).join("\n");
      await octokit.rest.issues.createComment({
        owner: config.owner,
        repo: config.repo,
        issue_number: issueNumber,
        body: `## Task Decomposed by PM\n\nThis task has been split into ${created.length} subtask(s) after review rejection:\n\n${subtaskList}\n\n**Decomposed at:** ${new Date().toISOString()}`,
      });

      return {
        parentIssue: issueNumber,
        subtasks: created,
        summary: `Decomposed #${issueNumber} into ${created.length} subtask(s): ${created.map((s) => `#${s.number}`).join(", ")}`,
      };
    }

    case "converge_project": {
      // PM drives the project toward completion in one iteration:
      // for each open issue: validate -> approve/reject -> decompose rejected.
      const factory = createGitHubFactory();
      const config = factory.getConfig();
      const octokit = factory.getOctokit();
      const store = getSharedAgentStore();
      const checkoutService = new TaskCheckoutService(
        factory,
        store,
        new AgentContextService(factory)
      );
      const projectId = args.projectId;
      const reviewerId = args.reviewerId;

      if (!projectId) return { success: false, message: "projectId is required" };

      const effects: ConvergeEffects = {
        settle: async (issue, outcome) => {
          const base = { factory, store, checkoutService, reviewerId, issueNumber: issue.number };
          if (outcome.approved) {
            await settleConvergedTask({
              ...base,
              approved: true,
              summary: outcome.summary,
              // No .catch: a failed comment/close must reach the report as an error.
              fallback: async () => {
                await octokit.rest.issues.createComment({
                  owner: config.owner,
                  repo: config.repo,
                  issue_number: issue.number,
                  body: `## Auto-Approved by Convergence Loop\n\nAll validation checks passed.\n**Approved at:** ${new Date().toISOString()}`,
                });
                await octokit.rest.issues.update({
                  owner: config.owner,
                  repo: config.repo,
                  issue_number: issue.number,
                  state: "closed",
                });
              },
            });
          } else {
            await settleConvergedTask({
              ...base,
              approved: false,
              feedback: outcome.findings.join("; "),
              fallback: async () => {
                await octokit.rest.issues.createComment({
                  owner: config.owner,
                  repo: config.repo,
                  issue_number: issue.number,
                  body: `## Auto-Rejected by Convergence Loop\n\nFindings:\n${outcome.findings.map((f) => `- ${f}`).join("\n")}\n\n**Rejected at:** ${new Date().toISOString()}`,
                });
              },
            });
          }
        },
        createFixSubtask: async (issue, findings) => {
          const failing = findings.filter((f) => f.includes("failing"));
          const { data: sub } = await octokit.rest.issues.create({
            owner: config.owner,
            repo: config.repo,
            title: `Fix: ${failing.join(", ")} in #${issue.number}`,
            body: `**Parent task:** #${issue.number} — ${issue.title}\n\nFix the failing tests identified in the convergence review.\n\n### Findings\n${findings.map((f) => `- ${f}`).join("\n")}`,
            labels: issue.labels,
          });
          return { number: sub.number, nodeId: sub.node_id };
        },
        addToProject: async (pid, nodeId) => {
          await getPMS().linking.addProjectItem({
            projectId: pid,
            contentId: nodeId,
            contentType: "issue",
          });
        },
      };
      return new ProjectConvergenceService(factory, new WorkProductStore(factory)).convergeProject(
        { projectId, dryRun: args.dryRun },
        effects
      );
    }

    case "cleanup_registry": {
      return new AgentRegistryCleanupService(getSharedAgentStore()).cleanup({
        staleAfterMinutes: args.staleAfterMinutes,
        dryRun: args.dryRun,
      });
    }

    case "converge_until_done": {
      // Returns after ONE iteration with a plan for what to do next.
      // The calling agent runs this in a loop until all issues are closed.
      const factory = createGitHubFactory();
      const projectId = args.projectId;
      const iteration = args.iteration || 1;
      const maxIterations = args.maxIterations || 10;
      if (!projectId) return { success: false, message: "projectId is required" };
      if (iteration > maxIterations)
        return { done: true, reason: "Max iterations reached", iteration };
      return new ProjectConvergenceService(factory, new WorkProductStore(factory)).planIteration(
        projectId,
        iteration,
        maxIterations
      );
    }

    default:
      unknownAction("agent_manage", originalAction);
  }
}
