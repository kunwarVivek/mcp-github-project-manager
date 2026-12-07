import { AGENT_FIELDS } from "../../../domain/agent-orchestration-types";
import { BaseGitHubRepository } from "./BaseRepository";

// ============================================================================
// GraphQL Queries and Mutations
// ============================================================================

const UPDATE_ITEM_POSITION_MUTATION = `
  mutation UpdateProjectV2ItemPosition($input: UpdateProjectV2ItemPositionInput!) {
    updateProjectV2ItemPosition(input: $input) {
      items(first: 5) {
        nodes {
          id
        }
      }
    }
  }
`;

const CONVERT_DRAFT_ISSUE_MUTATION = `
  mutation ConvertProjectV2DraftIssueItemToIssue($input: ConvertProjectV2DraftIssueItemToIssueInput!) {
    convertProjectV2DraftIssueItemToIssue(input: $input) {
      item {
        id
        content {
          ... on Issue {
            id
            number
            title
            url
            repository {
              nameWithOwner
            }
          }
        }
      }
    }
  }
`;

// `$repoOwner`/`$repoName` rather than `$owner`/`$repo`: the base repository
// injects its own configured owner and repo under those two names, which would
// silently overwrite the target repository's.
const RESOLVE_REPOSITORY_ID_QUERY = `
  query ResolveRepositoryId($repoOwner: String!, $repoName: String!) {
    repository(owner: $repoOwner, name: $repoName) {
      id
    }
  }
`;

const PROJECT_ISSUE_ITEMS_PAGE_SIZE = 100;
/** Hard stop for a malformed cursor chain: 100 pages x 100 items. */
const PROJECT_ISSUE_ITEMS_MAX_PAGES = 100;

const LIST_PROJECT_ISSUE_ITEMS_QUERY = `
  query ListProjectIssueItems($projectId: ID!, $first: Int!, $after: String) {
    node(id: $projectId) {
      ... on ProjectV2 {
        items(first: $first, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            content {
              ... on Issue {
                number
                title
                state
                body
                labels(first: 20) { nodes { name } }
                blockedBy(first: 20) { nodes { number state } }
                issueType { name }
                subIssuesSummary { total completed }
              }
            }
            fieldValues(first: 30) {
              nodes {
                ... on ProjectV2ItemFieldTextValue { field { ... on ProjectV2Field { name } } text }
                ... on ProjectV2ItemFieldSingleSelectValue { field { ... on ProjectV2SingleSelectField { name } } name }
              }
            }
          }
        }
      }
    }
  }
`;

// ============================================================================
// Types
// ============================================================================

/** An issue on a project board, with the agent-claim state stored on its item. */
export interface ProjectIssueItem {
  itemId: string;
  number: number;
  title: string;
  state: string;
  body: string;
  labels: string[];
  /** Agent id from `agent_claimed_by`; absent when unclaimed. */
  claimedBy?: string;
  /** `agent_status` option name (`unclaimed`, `in_progress`, `review`, ...), if set. */
  agentStatus?: string;
  /** Native `blockedBy` edges (`add_blocker`), with each blocker's state. */
  blockedBy?: { nodes: Array<{ number: number; state?: string }> };
  /** Native issue type name (`Epic`, `PRD`, `Task`, ...), when the issue has one. */
  issueType?: string;
  /** Sub-issues that are still open: an issue with any is a container, not claimable work. */
  openSubIssues?: number;
}

interface ListProjectIssueItemsResponse {
  node: {
    items: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: Array<{
        id: string;
        content: {
          number: number;
          title: string;
          state: string;
          body: string | null;
          labels: { nodes: Array<{ name: string }> };
          blockedBy?: { nodes: Array<{ number: number; state?: string }> };
          issueType?: { name: string } | null;
          subIssuesSummary?: { total: number; completed: number } | null;
        } | null;
        fieldValues: {
          nodes: Array<{
            field?: { name?: string };
            text?: string;
            name?: string;
          } | null>;
        };
      }>;
    };
  } | null;
}

/** The issue a draft was converted into, and the project item that now wraps it. */
export interface ConvertedDraftIssue {
  itemId: string;
  issueId: string;
  issueNumber: number;
  title: string;
  url: string;
  /** Repository in owner/repo format. */
  repository: string;
}

interface ConvertDraftIssueResponse {
  convertProjectV2DraftIssueItemToIssue: {
    item: {
      id: string;
      content: {
        id: string;
        number: number;
        title: string;
        url: string;
        repository: { nameWithOwner: string };
      } | null;
    };
  };
}

interface ResolveRepositoryIdResponse {
  repository: { id: string } | null;
}

// ============================================================================
// Repository Implementation
// ============================================================================

/**
 * Repository for GitHub Project V2 item mutations that are addressed by node
 * ID: converting a draft issue to a real issue and reordering an item.
 */
export class GitHubProjectItemRepository extends BaseGitHubRepository {
  /**
   * Resolve a repository's owner/name to its GraphQL node ID.
   *
   * @throws Error if the repository does not exist.
   */
  async resolveRepositoryId(owner: string, name: string): Promise<string> {
    const response = await this.graphql<ResolveRepositoryIdResponse>(RESOLVE_REPOSITORY_ID_QUERY, {
      repoOwner: owner,
      repoName: name,
    });

    if (!response.repository) {
      throw new Error(`Repository '${owner}/${name}' not found`);
    }

    return response.repository.id;
  }

  /**
   * Convert a draft issue project item into an issue of the given repository.
   *
   * @param itemId - ProjectV2Item node ID of the draft issue
   * @param repositoryId - Node ID of the target repository
   */
  async convertDraftIssue(itemId: string, repositoryId: string): Promise<ConvertedDraftIssue> {
    const response = await this.graphql<ConvertDraftIssueResponse>(CONVERT_DRAFT_ISSUE_MUTATION, {
      input: { itemId, repositoryId },
    });

    const item = response.convertProjectV2DraftIssueItemToIssue.item;
    const issue = item.content;
    if (!issue) {
      throw new Error(`Item '${itemId}' was not converted to an issue (is it a draft issue?)`);
    }

    return {
      itemId: item.id,
      issueId: issue.id,
      issueNumber: issue.number,
      title: issue.title,
      url: issue.url,
      repository: issue.repository.nameWithOwner,
    };
  }

  /**
   * Move an item within a project.
   *
   * @param afterId - Item to place the moved item after; omit for first position
   */
  async updateItemPosition(projectId: string, itemId: string, afterId?: string): Promise<void> {
    const input: { projectId: string; itemId: string; afterId?: string } = { projectId, itemId };
    if (afterId) {
      input.afterId = afterId;
    }

    await this.graphql(UPDATE_ITEM_POSITION_MUTATION, { input });
  }

  /**
   * Every issue on a project board, following cursors to the last page.
   * Draft issues and pull requests are skipped (they carry no issue content).
   *
   * @throws Error if the project node does not exist.
   */
  async listAllIssueItems(projectId: string): Promise<ProjectIssueItem[]> {
    const issues: ProjectIssueItem[] = [];
    let after: string | null = null;

    for (let page = 0; page < PROJECT_ISSUE_ITEMS_MAX_PAGES; page++) {
      const response: ListProjectIssueItemsResponse =
        await this.graphql<ListProjectIssueItemsResponse>(LIST_PROJECT_ISSUE_ITEMS_QUERY, {
          projectId,
          first: PROJECT_ISSUE_ITEMS_PAGE_SIZE,
          after,
        });
      if (!response.node?.items) {
        throw new Error(`Project '${projectId}' not found`);
      }

      const { nodes, pageInfo } = response.node.items;
      for (const node of nodes) {
        const content = node.content;
        if (!content || content.number == null) continue;

        let claimedBy: string | undefined;
        let agentStatus: string | undefined;
        for (const value of node.fieldValues.nodes) {
          if (!value?.field?.name) continue;
          if (value.field.name === AGENT_FIELDS.CLAIMED_BY && value.text) claimedBy = value.text;
          if (value.field.name === AGENT_FIELDS.STATUS && value.name) agentStatus = value.name;
        }

        issues.push({
          itemId: node.id,
          number: content.number,
          title: content.title,
          state: content.state,
          body: content.body ?? "",
          labels: content.labels.nodes.map((l) => l.name),
          claimedBy,
          agentStatus,
          ...(content.blockedBy ? { blockedBy: content.blockedBy } : {}),
          ...(content.issueType ? { issueType: content.issueType.name } : {}),
          ...(content.subIssuesSummary
            ? { openSubIssues: content.subIssuesSummary.total - content.subIssuesSummary.completed }
            : {}),
        });
      }

      if (!pageInfo.hasNextPage || !pageInfo.endCursor) return issues;
      after = pageInfo.endCursor;
    }

    throw new Error(
      `Project '${projectId}' has more than ${PROJECT_ISSUE_ITEMS_MAX_PAGES * PROJECT_ISSUE_ITEMS_PAGE_SIZE} items; refusing to read an unbounded board`
    );
  }
}
