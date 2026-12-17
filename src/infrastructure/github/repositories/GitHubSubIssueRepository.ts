import { ValidationError } from "../../../domain/errors";
import { collectConnection } from "../util/paginate";
import { BaseGitHubRepository } from "./BaseRepository";
import type {
  ParentIssueResult,
  ReprioritizeSubIssueResult,
  SubIssueListItem,
  SubIssueListResult,
  SubIssueResult,
} from "./types";

// ============================================================================
// GraphQL Response Types
// ============================================================================

interface AddSubIssueResponse {
  addSubIssue: {
    issue: {
      id: string;
      title: string;
    };
    subIssue: {
      id: string;
      number: number;
      title: string;
      state: "OPEN" | "CLOSED";
      url: string;
    };
  };
}

interface RemoveSubIssueResponse {
  removeSubIssue: {
    issue: {
      id: string;
    };
    subIssue: {
      id: string;
    };
  };
}

// `ReprioritizeSubIssuePayload` carries only the parent `issue` (verified against the live
// schema: clientMutationId, issue). Unlike add/removeSubIssue it has no `subIssue` field.
interface ReprioritizeSubIssueResponse {
  reprioritizeSubIssue: {
    issue: {
      id: string;
      title: string;
    };
  };
}

interface FirstSubIssueResponse {
  node: {
    id: string;
    title: string;
    subIssues: { nodes: Array<{ id: string }> };
  } | null;
}

interface ListSubIssuesResponse {
  node: {
    subIssues: {
      nodes: Array<{
        id: string;
        number: number;
        title: string;
        state: "OPEN" | "CLOSED";
        url: string;
      }>;
      pageInfo: {
        hasNextPage: boolean;
        endCursor: string | null;
      };
      totalCount: number;
    };
    subIssuesSummary: {
      total: number;
      completed: number;
      percentCompleted: number;
    };
  } | null;
}

interface GetParentIssueResponse {
  node: {
    parent: {
      id: string;
      number: number;
      title: string;
      state: "OPEN" | "CLOSED";
      url: string;
    } | null;
  } | null;
}

// ============================================================================
// GraphQL Queries and Mutations
// ============================================================================

const ADD_SUB_ISSUE_MUTATION = `
  mutation AddSubIssue($input: AddSubIssueInput!) {
    addSubIssue(input: $input) {
      issue {
        id
        title
      }
      subIssue {
        id
        number
        title
        state
        url
      }
    }
  }
`;

const REMOVE_SUB_ISSUE_MUTATION = `
  mutation RemoveSubIssue($input: RemoveSubIssueInput!) {
    removeSubIssue(input: $input) {
      issue {
        id
      }
      subIssue {
        id
      }
    }
  }
`;

const REPRIORITIZE_SUB_ISSUE_MUTATION = `
  mutation ReprioritizeSubIssue($input: ReprioritizeSubIssueInput!) {
    reprioritizeSubIssue(input: $input) {
      issue {
        id
        title
      }
    }
  }
`;

const FIRST_SUB_ISSUE_QUERY = `
  query FirstSubIssue($issueId: ID!) {
    node(id: $issueId) {
      ... on Issue {
        id
        title
        subIssues(first: 1) {
          nodes {
            id
          }
        }
      }
    }
  }
`;

const LIST_SUB_ISSUES_QUERY = `
  query ListSubIssues($issueId: ID!, $first: Int!, $after: String) {
    node(id: $issueId) {
      ... on Issue {
        subIssues(first: $first, after: $after) {
          nodes {
            id
            number
            title
            state
            url
          }
          pageInfo {
            hasNextPage
            endCursor
          }
          totalCount
        }
        subIssuesSummary {
          total
          completed
          percentCompleted
        }
      }
    }
  }
`;

const GET_PARENT_ISSUE_QUERY = `
  query GetParentIssue($issueId: ID!) {
    node(id: $issueId) {
      ... on Issue {
        parent {
          id
          number
          title
          state
          url
        }
      }
    }
  }
`;

const ISSUE_TIMELINE_QUERY = `
  query IssueTimeline($owner: String!, $repo: String!, $number: Int!, $after: String) {
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        timelineItems(first: 100, after: $after) {
          nodes {
            __typename
            ... on LabeledEvent { id createdAt actor { login } label { name } }
            ... on UnlabeledEvent { id createdAt actor { login } label { name } }
            ... on AssignedEvent { id createdAt actor { login } assignee { ... on User { login } ... on Bot { login } ... on Mannequin { login } ... on Organization { login } } }
            ... on UnassignedEvent { id createdAt actor { login } assignee { ... on User { login } ... on Bot { login } ... on Mannequin { login } ... on Organization { login } } }
            ... on ClosedEvent { id createdAt actor { login } stateReason }
            ... on ReopenedEvent { id createdAt actor { login } }
            ... on MilestonedEvent { id createdAt actor { login } milestoneTitle }
            ... on DemilestonedEvent { id createdAt actor { login } milestoneTitle }
            ... on RenamedTitleEvent { id createdAt actor { login } previousTitle currentTitle }
            ... on AddedToProjectV2Event { id createdAt actor { login } project { title } }
            ... on RemovedFromProjectV2Event { id createdAt actor { login } project { title } }
            ... on ProjectV2ItemStatusChangedEvent { id createdAt actor { login } previousStatus status project { title } }
            ... on CrossReferencedEvent { id createdAt actor { login } source { __typename ... on Issue { number title url } ... on PullRequest { number title url } } }
            ... on IssueComment { id createdAt author { login } url }
            ... on SubIssueAddedEvent { id createdAt actor { login } subIssue { number title } }
            ... on SubIssueRemovedEvent { id createdAt actor { login } subIssue { number title } }
            ... on ParentIssueAddedEvent { id createdAt actor { login } parent { number title } }
            ... on ParentIssueRemovedEvent { id createdAt actor { login } parent { number title } }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    }
  }
`;

/**
 * One raw timeline item. Only `__typename` is guaranteed; the other fields
 * depend on the event kind (see {@link ISSUE_TIMELINE_QUERY}).
 */
export interface IssueTimelineNode {
  __typename: string;
  id?: string;
  createdAt?: string;
  actor?: { login: string } | null;
  author?: { login: string } | null;
  label?: { name: string } | null;
  assignee?: { login?: string } | null;
  stateReason?: string | null;
  milestoneTitle?: string | null;
  previousTitle?: string | null;
  currentTitle?: string | null;
  project?: { title: string } | null;
  previousStatus?: string | null;
  status?: string | null;
  source?: { __typename: string; number?: number; title?: string; url?: string } | null;
  url?: string | null;
  subIssue?: { number: number; title: string } | null;
  parent?: { number: number; title: string } | null;
}

interface IssueTimelineResponse {
  repository: {
    issue: {
      timelineItems: {
        nodes: Array<IssueTimelineNode | null>;
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    } | null;
  } | null;
}

// ============================================================================
// Repository Implementation
// ============================================================================

/**
 * Repository for managing GitHub sub-issue relationships.
 *
 * Sub-issues allow creating parent-child hierarchies between issues.
 * GitHub enforces a maximum depth of 8 levels and 100 sub-issues per parent.
 */
export class GitHubSubIssueRepository extends BaseGitHubRepository {
  /**
   * Add an existing issue as a sub-issue of a parent issue.
   *
   * @param parentIssueId - Node ID of the parent issue (e.g., 'I_kwDO...')
   * @param subIssueId - Node ID of the issue to add as sub-issue
   * @param replaceParent - If true, replaces existing parent; if false (default), fails if issue already has a parent
   * @returns The created sub-issue relationship
   * @throws Error if the issue already has a parent and replaceParent is false
   * @throws Error if max depth (8 levels) would be exceeded
   * @throws Error if parent already has 100 sub-issues
   */
  async addSubIssue(
    parentIssueId: string,
    subIssueId: string,
    replaceParent: boolean = false
  ): Promise<SubIssueResult> {
    await this.assertNodesInAllowedRepos([parentIssueId, subIssueId]);
    const response = await this.graphql<AddSubIssueResponse>(ADD_SUB_ISSUE_MUTATION, {
      input: {
        issueId: parentIssueId,
        subIssueId: subIssueId,
        replaceParent,
      },
    });

    return {
      issue: {
        id: response.addSubIssue.issue.id,
        title: response.addSubIssue.issue.title,
      },
      subIssue: {
        id: response.addSubIssue.subIssue.id,
        number: response.addSubIssue.subIssue.number,
        title: response.addSubIssue.subIssue.title,
        state: response.addSubIssue.subIssue.state,
        url: response.addSubIssue.subIssue.url,
      },
    };
  }

  /**
   * List sub-issues of a parent issue.
   *
   * @param issueId - Node ID of the parent issue
   * @param first - Number of sub-issues to return (default: 50, max: 100)
   * @param after - Cursor for pagination
   * @returns List of sub-issues with summary and pagination info
   */
  async listSubIssues(
    issueId: string,
    first: number = 50,
    after?: string
  ): Promise<SubIssueListResult> {
    const response = await this.graphql<ListSubIssuesResponse>(LIST_SUB_ISSUES_QUERY, {
      issueId,
      first: Math.min(first, 100),
      after: after || null,
    });

    if (!response.node) {
      throw new Error(`Issue with ID ${issueId} not found`);
    }

    const subIssues: SubIssueListItem[] = response.node.subIssues.nodes.map((node, index) => ({
      id: node.id,
      number: node.number,
      title: node.title,
      state: node.state,
      url: node.url,
      position: index,
    }));

    return {
      subIssues,
      summary: {
        total: response.node.subIssuesSummary.total,
        completed: response.node.subIssuesSummary.completed,
        percentCompleted: response.node.subIssuesSummary.percentCompleted,
      },
      pageInfo: {
        hasNextPage: response.node.subIssues.pageInfo.hasNextPage,
        endCursor: response.node.subIssues.pageInfo.endCursor ?? undefined,
      },
      totalCount: response.node.subIssues.totalCount,
    };
  }

  /**
   * Get the parent issue of an issue.
   *
   * @param issueId - Node ID of the issue to check
   * @returns The parent issue if it exists, null otherwise
   */
  async getParentIssue(issueId: string): Promise<ParentIssueResult | null> {
    const response = await this.graphql<GetParentIssueResponse>(GET_PARENT_ISSUE_QUERY, {
      issueId,
    });

    if (!response.node) {
      throw new Error(`Issue with ID ${issueId} not found`);
    }

    if (!response.node.parent) {
      return null;
    }

    return {
      id: response.node.parent.id,
      number: response.node.parent.number,
      title: response.node.parent.title,
      state: response.node.parent.state,
      url: response.node.parent.url,
    };
  }

  /**
   * Reprioritize (reorder) a sub-issue within its parent's sub-issue list.
   *
   * @param parentIssueId - Node ID of the parent issue
   * @param subIssueId - Node ID of the sub-issue to move
   * @param afterId - Node ID of the sub-issue to place after; omit to move to the top
   * @returns The parent issue whose sub-issue list was reordered
   *
   * GitHub requires exactly one of `beforeId` / `afterId` (both null is rejected), so the top
   * position is expressed as `beforeId` = the parent's current first sub-issue. When the
   * sub-issue is already first nothing is sent.
   */
  async reprioritizeSubIssue(
    parentIssueId: string,
    subIssueId: string,
    afterId?: string
  ): Promise<ReprioritizeSubIssueResult> {
    await this.assertNodesInAllowedRepos([parentIssueId, subIssueId]);
    let position: { afterId: string } | { beforeId: string };
    if (afterId) {
      position = { afterId };
    } else {
      const head = await this.graphql<FirstSubIssueResponse>(FIRST_SUB_ISSUE_QUERY, {
        issueId: parentIssueId,
      });
      if (!head.node) {
        throw new Error(`Issue with ID ${parentIssueId} not found`);
      }
      const first = head.node.subIssues.nodes[0];
      if (!first) {
        throw new ValidationError(
          `Issue ${subIssueId} is not a sub-issue of ${parentIssueId}: the parent has no sub-issues`
        );
      }
      if (first.id === subIssueId) {
        return { issue: { id: head.node.id, title: head.node.title } };
      }
      position = { beforeId: first.id };
    }
    const response = await this.graphql<ReprioritizeSubIssueResponse>(
      REPRIORITIZE_SUB_ISSUE_MUTATION,
      {
        input: {
          issueId: parentIssueId,
          subIssueId: subIssueId,
          ...position,
        },
      }
    );

    return {
      issue: {
        id: response.reprioritizeSubIssue.issue.id,
        title: response.reprioritizeSubIssue.issue.title,
      },
    };
  }

  /**
   * Remove a sub-issue from its parent.
   *
   * This removes the parent-child relationship but does not delete the issue.
   *
   * @param parentIssueId - Node ID of the parent issue
   * @param subIssueId - Node ID of the sub-issue to remove
   */
  async removeSubIssue(parentIssueId: string, subIssueId: string): Promise<void> {
    await this.assertNodesInAllowedRepos([parentIssueId, subIssueId]);
    await this.graphql<RemoveSubIssueResponse>(REMOVE_SUB_ISSUE_MUTATION, {
      input: {
        issueId: parentIssueId,
        subIssueId: subIssueId,
      },
    });
  }

  /**
   * Resolve an issue number in the configured repository to its GraphQL node ID.
   * Sub-issue mutations/queries take node IDs, while callers know issue numbers.
   *
   * @throws Error if the issue is not found
   */
  async getIssueNodeId(issueNumber: number): Promise<string> {
    return this.resolveIssueNodeId(issueNumber);
  }

  /**
   * Read the full timeline (labels, assignees, state, milestone, title,
   * project, cross-reference, comment and parent/sub-issue events) of an issue.
   *
   * @throws Error if the issue is not found
   */
  async getIssueTimeline(issueNumber: number): Promise<IssueTimelineNode[]> {
    let found = false;
    const nodes = await collectConnection<IssueTimelineNode | null>(
      async (after) => {
        const response = await this.graphql<IssueTimelineResponse>(ISSUE_TIMELINE_QUERY, {
          owner: this.owner,
          repo: this.repo,
          number: issueNumber,
          after,
        });
        const issue = response.repository?.issue;
        if (!issue) return null;
        found = true;
        return issue.timelineItems;
      },
      this.logger,
      `Timeline of issue #${issueNumber}`
    );

    if (!found) {
      throw new Error(`Issue #${issueNumber} not found in ${this.owner}/${this.repo}`);
    }
    return nodes.filter((node): node is IssueTimelineNode => node !== null);
  }
}
