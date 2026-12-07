import type { TaskRefusalCode, WorkProduct } from "../../domain/agent-orchestration-types";
import { AGENT_FIELDS } from "../../domain/agent-orchestration-types";
import { defaultOpsPolicyDocument, type OpsPolicyProvider } from "../../domain/policy";
import type { AgentStore } from "../../infrastructure/agent/AgentStore";
import type { WorkProductStore } from "../../infrastructure/agent/WorkProductStore";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import { projectFieldUnionSelection } from "../../infrastructure/github/project-field-fragments";
import { safeCall } from "../utils/safeCall";
import { claimantChain } from "./AgentHeartbeatResolver";
import { checkPrLinksIssue } from "./PrLinkage";
import { invalidTaskId, parseTaskId } from "./task-id";

// ---------------------------------------------------------------------------
// GraphQL helpers
// ---------------------------------------------------------------------------

/** Find the project item ID for an issue in a project. */
const FIND_PROJECT_ITEM_QUERY = `
  query($owner: String!, $repo: String!, $issueNumber: Int!) {
    repository(owner: $owner, name: $repo) {
      issue(number: $issueNumber) {
        projectItems(first: 10) {
          nodes {
            id
            project { id }
            fieldValues(first: 30) {
              nodes {
                ... on ProjectV2ItemFieldTextValue  { field { ... on ProjectV2Field { name } } text }
                ... on ProjectV2ItemFieldNumberValue { field { ... on ProjectV2Field { name } } number }
              }
            }
          }
        }
      }
    }
  }
`;

interface ProjectItemNode {
  id: string;
  project: { id: string };
  fieldValues: {
    nodes: Array<{
      field?: { name: string };
      text?: string;
      number?: number;
    }>;
  };
}

/** The ISO claim time stored in the item's `agent_claimed_at` text field, if it is set. */
function claimedAtOf(item: ProjectItemNode): string | undefined {
  const value = item.fieldValues.nodes.find((n) => n.field?.name === AGENT_FIELDS.CLAIMED_AT)?.text;
  return value && !Number.isNaN(new Date(value).getTime()) ? value : undefined;
}

interface FindProjectItemResponse {
  repository: {
    issue: {
      projectItems: {
        nodes: ProjectItemNode[];
      };
    } | null;
  };
}

const LIST_FIELDS_QUERY = `
  query($projectId: ID!) {
    node(id: $projectId) {
      ... on ProjectV2 {
        fields(first: 50) {
          nodes {
            ${projectFieldUnionSelection({ singleSelect: "options { id name }" })}
          }
        }
      }
    }
  }
`;

interface FieldNode {
  id: string;
  name: string;
  dataType: string;
  options?: Array<{ id: string; name: string }>;
}

interface ListFieldsResponse {
  node: {
    fields: {
      nodes: FieldNode[];
    };
  };
}

const UPDATE_TEXT_FIELD = `
  mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $value: String!) {
    updateProjectV2ItemFieldValue(input: {
      projectId: $projectId
      itemId: $itemId
      fieldId: $fieldId
      value: { text: $value }
    }) { projectV2Item { id } }
  }
`;

const UPDATE_NUMBER_FIELD = `
  mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $value: Float!) {
    updateProjectV2ItemFieldValue(input: {
      projectId: $projectId
      itemId: $itemId
      fieldId: $fieldId
      value: { number: $value }
    }) { projectV2Item { id } }
  }
`;

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/** Outcome of a submission: stored, or refused with a stable code and what to do about it. */
export type SubmitWorkProductResult =
  | { success: true; product: WorkProduct; warnings?: string[] }
  | { success: false; code: TaskRefusalCode; message: string };

/**
 * Manages work product submissions and queries.
 *
 * Only the agent holding the task (or one of its subagents) may submit for it.
 * When the work-loop policy requires a linked PR, the product must name a PR
 * that exists and closes the issue. A stored product also writes the issue's
 * `agent_work_branch` and `agent_pr_number` on the board; it does not move the
 * task into review — `submit_for_review` does.
 */
export class WorkProductService {
  private readonly factory: GitHubRepositoryFactory;
  private readonly workProductStore: WorkProductStore;

  private readonly agents: Pick<AgentStore, "listAgents">;
  private readonly policy: OpsPolicyProvider;

  constructor(
    factory: GitHubRepositoryFactory,
    workProductStore: WorkProductStore,
    agents: Pick<AgentStore, "listAgents">,
    policy?: OpsPolicyProvider
  ) {
    this.factory = factory;
    this.workProductStore = workProductStore;
    this.agents = agents;
    this.policy = policy ?? { get: async () => defaultOpsPolicyDocument(new Date()) };
  }

  /** Submit a work product: check the holder and the PR link, store it, update project fields. */
  async submitWorkProduct(product: WorkProduct): Promise<SubmitWorkProductResult> {
    return safeCall(async () => {
      const issueNumber = parseTaskId(product.taskId);
      if (issueNumber === undefined) return invalidTaskId(product.taskId);

      const registry = await this.agents.listAgents();
      const byId = new Map(registry.map((a) => [a.id, a]));
      const submitter = byId.get(product.agentId);
      if (!submitter) {
        return {
          success: false,
          code: "AGENT_NOT_FOUND",
          message: `Agent not found: ${product.agentId}`,
        };
      }
      const holdsIt = claimantChain(submitter, byId).some(
        (id) => byId.get(id)?.currentTaskId === product.taskId
      );
      if (!holdsIt) {
        return {
          success: false,
          code: "NOT_TASK_OWNER",
          message:
            `Agent ${product.agentId} does not hold task ${product.taskId}` +
            `${submitter.currentTaskId ? ` (it holds ${submitter.currentTaskId})` : " (it holds no task)"}: ` +
            `only the agent working on a task submits its work product.`,
        };
      }

      const { workLoop } = await this.policy.get();
      let prUrl = product.prUrl;
      if (workLoop.requireLinkedPr) {
        if (product.prNumber === undefined) {
          return {
            success: false,
            code: "PR_REQUIRED",
            message:
              `The work-loop policy requires a linked pull request: open a PR that closes #${issueNumber} and submit its number as prNumber. ` +
              `noPrReason is accepted only when the policy has requireLinkedPr turned off.`,
          };
        }
        const link = await checkPrLinksIssue(this.factory, issueNumber, product.prNumber);
        if (!link.ok) return { success: false, code: link.code, message: link.message };
        prUrl = link.prUrl;
      }

      // Best-effort: locate the claimed project item. Its agent_claimed_at is
      // the only surviving record of the claim time (it is cleared on
      // completion), so stamp it on the product for cycle-time metrics.
      const item = await this.findProjectItem(issueNumber).catch(() => undefined);
      const claimedAt = item ? claimedAtOf(item) : undefined;
      const stamped: WorkProduct = {
        ...product,
        ...(prUrl ? { prUrl } : {}),
        ...(claimedAt && !product.claimedAt ? { claimedAt } : {}),
      };

      // Persist the work product
      await this.workProductStore.submit(issueNumber, stamped);

      // The product is stored; a board field that could not be written is reported, not hidden.
      const warnings: string[] = [];
      if (item) {
        await this.updateProjectFields(item, stamped).catch((error) => {
          warnings.push(
            `Work product stored, but the board fields (agent_work_branch, agent_pr_number) of #${issueNumber} could not be written: ${error instanceof Error ? error.message : String(error)}`
          );
        });
      }
      return { success: true, product: stamped, ...(warnings.length > 0 ? { warnings } : {}) };
    });
  }

  /** List work products for an issue. */
  async listWorkProducts(issueNumber: number): Promise<WorkProduct[]> {
    return safeCall(() => this.workProductStore.listForIssue(issueNumber));
  }

  /** List all work products submitted by a specific agent (across issues). */
  async getWorkProductsByAgent(agentId: string): Promise<WorkProduct[]> {
    return safeCall(async () => {
      // WorkProductStore only supports per-issue listing, so we need to
      // scan the agent store's known tasks. For now, use the octokit REST API
      // to find issues with agent comments, then filter.
      const config = this.factory.getConfig();
      const octokit = this.factory.getOctokit();

      // Search for issues that have agent work product comments
      const { data: issues } = await octokit.rest.issues.listForRepo({
        owner: config.owner,
        repo: config.repo,
        state: "all",
        per_page: 100,
      });

      const results: WorkProduct[] = [];
      for (const issue of issues) {
        if (issue.pull_request) continue; // skip PRs
        const products = await this.workProductStore.listForIssue(issue.number);
        for (const p of products) {
          if (p.agentId === agentId) {
            results.push(p);
          }
        }
      }

      return results;
    });
  }

  // -----------------------------------------------------------------------
  // Private helpers
  // -----------------------------------------------------------------------

  /** The first project item of an issue, with its text/number field values. */
  private async findProjectItem(issueNumber: number): Promise<ProjectItemNode | undefined> {
    const config = this.factory.getConfig();
    const itemResp = await this.factory.graphql<FindProjectItemResponse>(FIND_PROJECT_ITEM_QUERY, {
      owner: config.owner,
      repo: config.repo,
      issueNumber,
    });
    return itemResp.repository.issue?.projectItems.nodes[0];
  }

  /** Update agent_work_branch and agent_pr_number on the project item. */
  private async updateProjectFields(item: ProjectItemNode, product: WorkProduct): Promise<void> {
    const projectId = item.project.id;
    const itemId = item.id;

    // Load project fields to find our custom field IDs
    const fieldsResp = await this.factory.graphql<ListFieldsResponse>(LIST_FIELDS_QUERY, {
      projectId,
    });

    const fields = fieldsResp.node.fields.nodes;
    const fieldMap = new Map(fields.map((f) => [f.name, f]));

    // Update branch
    if (product.branch) {
      const branchField = fieldMap.get(AGENT_FIELDS.WORK_BRANCH);
      if (branchField) {
        await this.factory.graphql(UPDATE_TEXT_FIELD, {
          projectId,
          itemId,
          fieldId: branchField.id,
          value: product.branch,
        });
      }
    }

    // Update PR number
    if (product.prNumber != null) {
      const prField = fieldMap.get(AGENT_FIELDS.PR_NUMBER);
      if (prField) {
        await this.factory.graphql(UPDATE_NUMBER_FIELD, {
          projectId,
          itemId,
          fieldId: prField.id,
          value: product.prNumber,
        });
      }
    }
  }
}
