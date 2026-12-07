import { AGENT_FIELDS } from "../../domain/agent-orchestration-types";
import { AgentNotFoundError, type AgentStore } from "../../infrastructure/agent/AgentStore";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import { projectFieldUnionSelection } from "../../infrastructure/github/project-field-fragments";
import type { OctokitInstance } from "../../infrastructure/github/types";
import { Logger } from "../../infrastructure/logger";
import type { ConvergeEffects } from "./ProjectConvergenceService";
import type { TaskCheckoutService } from "./TaskCheckoutService";

const logger = Logger.getInstance();

/** Hidden marker tying a Fix subtask to the parent it was decomposed from. */
const fixMarker = (parent: number): string => `<!-- converge-fix:parent=${parent} -->`;

/** The open Fix subtask carrying `marker`, looked up among the 200 most recently created open issues. */
async function findOpenFixSubtask(
  octokit: OctokitInstance,
  config: { owner: string; repo: string },
  marker: string
): Promise<{ number: number; node_id: string } | undefined> {
  for (let page = 1; page <= 2; page++) {
    const { data } = await octokit.rest.issues.listForRepo({
      owner: config.owner,
      repo: config.repo,
      state: "open",
      sort: "created",
      direction: "desc",
      per_page: 100,
      page,
    });
    const found = data.find((item) => !item.pull_request && item.body?.includes(marker));
    if (found) return { number: found.number, node_id: found.node_id };
    if (data.length < 100) break;
  }
  return undefined;
}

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
  checkoutService: Pick<TaskCheckoutService, "approveTask" | "rejectTask">;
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
        : await params.checkoutService.rejectTask(
            params.reviewerId,
            taskId,
            params.feedback ??
              "Rejected by convergence: the newest work product did not pass validation."
          );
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

/**
 * The side effects `ProjectConvergenceService.convergeProject` performs on GitHub:
 * settling a task through the reviewer lifecycle (with a board/comment fallback),
 * creating a "Fix:" subtask, and adding it to the project.
 */
export function createConvergeEffects(deps: {
  factory: GitHubRepositoryFactory;
  store: AgentStore;
  checkoutService: Pick<TaskCheckoutService, "approveTask" | "rejectTask">;
  reviewerId?: string;
  addToProject: (projectId: string, nodeId: string) => Promise<void>;
}): ConvergeEffects {
  const { factory, store, checkoutService, reviewerId } = deps;
  const config = factory.getConfig();
  const octokit = factory.getOctokit();
  return {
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
      // Marker-deduped: running the loop again while the Fix subtask is open reuses it.
      const marker = fixMarker(issue.number);
      let sub = await findOpenFixSubtask(octokit, config, marker);
      const reused = sub !== undefined;
      if (!sub) {
        const failing = findings.filter((f) => f.includes("failing"));
        ({ data: sub } = await octokit.rest.issues.create({
          owner: config.owner,
          repo: config.repo,
          title: `Fix: ${failing.join(", ")} in #${issue.number}`,
          body: `**Parent task:** #${issue.number} — ${issue.title}\n\nFix the failing tests identified in the convergence review.\n\n### Findings\n${findings.map((f) => `- ${f}`).join("\n")}\n\n${marker}`,
          labels: issue.labels,
        }));
      }
      // The parent cannot be reworked on until its Fix subtask is done.
      let linkError: string | undefined;
      try {
        const issues = factory.createIssueRepository();
        const existing = await issues.listBlockers(String(issue.number));
        if (!existing.some((edge) => edge.blockingIssueNumber === sub.number)) {
          await issues.addBlocker(String(issue.number), String(sub.number));
        }
      } catch (error) {
        linkError = error instanceof Error ? error.message : String(error);
      }
      return { number: sub.number, nodeId: sub.node_id, reused, linkError };
    },
    addToProject: deps.addToProject,
  };
}
