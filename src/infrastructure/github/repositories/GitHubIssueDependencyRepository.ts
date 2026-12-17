import { ResourceNotFoundError } from "../../../domain/errors";
import { ResourceType } from "../../../domain/resource-types";
import { BaseGitHubRepository } from "./BaseRepository";

// ============================================================================
// GraphQL Queries and Mutations
//
// The native "blocked by" edges of GitHub's issue graph. The schema was
// verified against the live API (2026-10-21):
//
//   Issue.blockedBy(orderBy, after, before, first, last): IssueConnection!
//   Issue.blocking(orderBy, after, before, first, last): IssueConnection!
//   Mutation.addBlockedBy(input: AddBlockedByInput!): AddBlockedByPayload
//   Mutation.removeBlockedBy(input: RemoveBlockedByInput!): RemoveBlockedByPayload
//
//   AddBlockedByInput    { issueId: ID!, blockingIssueId: ID! }
//   RemoveBlockedByInput { issueId: ID!, blockingIssueId: ID! }
//
// `issueId` is the blocked issue, `blockingIssueId` is the issue that blocks
// it.
// ============================================================================

const LIST_BLOCKERS_QUERY = `
  query ListBlockers($issueId: ID!) {
    node(id: $issueId) {
      ... on Issue {
        id
        number
        blockedBy(first: 100) {
          nodes {
            id
            number
            title
            state
          }
        }
      }
    }
  }
`;

const LIST_BLOCKING_QUERY = `
  query ListBlocking($issueId: ID!) {
    node(id: $issueId) {
      ... on Issue {
        id
        number
        blocking(first: 100) {
          nodes {
            id
            number
            title
            state
          }
        }
      }
    }
  }
`;

const ADD_BLOCKED_BY_MUTATION = `
  mutation AddBlockedBy($input: AddBlockedByInput!) {
    addBlockedBy(input: $input) {
      issue {
        id
        number
      }
      blockingIssue {
        id
        number
        title
        state
      }
    }
  }
`;

const REMOVE_BLOCKED_BY_MUTATION = `
  mutation RemoveBlockedBy($input: RemoveBlockedByInput!) {
    removeBlockedBy(input: $input) {
      issue {
        id
        number
      }
      blockingIssue {
        id
        number
      }
    }
  }
`;

// ============================================================================
// Response Types
// ============================================================================

/** One end of a native issue edge. */
export interface IssueEdgeNode {
  id: string;
  number: number;
  title: string;
  state: string;
}

interface ListBlockersResponse {
  node: {
    id: string;
    number: number;
    blockedBy: { nodes: IssueEdgeNode[] } | null;
  } | null;
}

interface ListBlockingResponse {
  node: {
    id: string;
    number: number;
    blocking: { nodes: IssueEdgeNode[] } | null;
  } | null;
}

interface AddBlockedByResponse {
  addBlockedBy: {
    issue: { id: string; number: number };
    blockingIssue: IssueEdgeNode | null;
  } | null;
}

interface RemoveBlockedByResponse {
  removeBlockedBy: {
    issue: { id: string; number: number };
    blockingIssue: { id: string; number: number } | null;
  } | null;
}

// ============================================================================
// Repository Implementation
// ============================================================================

/**
 * Repository for GitHub's native issue dependency edges ("blocked by").
 *
 * The edges are native-only: there is no label emulation, and a GraphQL
 * schema error surfaces to the caller.
 */
export class GitHubIssueDependencyRepository extends BaseGitHubRepository {
  /** The issues that block the given issue. */
  async listBlockers(issueNodeId: string): Promise<IssueEdgeNode[]> {
    const response = await this.graphql<ListBlockersResponse>(LIST_BLOCKERS_QUERY, {
      issueId: issueNodeId,
    });

    if (!response.node) {
      throw new Error(`Issue with ID ${issueNodeId} not found`);
    }

    return response.node.blockedBy?.nodes ?? [];
  }

  /** The issues the given issue blocks. */
  async listBlocking(issueNodeId: string): Promise<IssueEdgeNode[]> {
    const response = await this.graphql<ListBlockingResponse>(LIST_BLOCKING_QUERY, {
      issueId: issueNodeId,
    });

    if (!response.node) {
      throw new Error(`Issue with ID ${issueNodeId} not found`);
    }

    return response.node.blocking?.nodes ?? [];
  }

  /**
   * Makes an issue blocked by another one.
   *
   * @param issueNodeId - Node id of the blocked issue
   * @param blockingNodeId - Node id of the issue that blocks it
   */
  async addBlocker(issueNodeId: string, blockingNodeId: string): Promise<IssueEdgeNode> {
    await this.assertNodesInAllowedRepos([issueNodeId, blockingNodeId]);
    const response = await this.graphql<AddBlockedByResponse>(ADD_BLOCKED_BY_MUTATION, {
      input: {
        issueId: issueNodeId,
        blockingIssueId: blockingNodeId,
      },
    });

    const payload = response.addBlockedBy;
    if (!payload?.blockingIssue) {
      throw new Error(
        `Could not add "blocked by" edge: issue ${issueNodeId} is not blocked by ${blockingNodeId}`
      );
    }

    return payload.blockingIssue;
  }

  /**
   * Removes a "blocked by" edge.
   *
   * GitHub's `removeBlockedBy` succeeds when the edge does not exist, so the
   * edge is read first: removing one that is not there is a truthful refusal
   * (`ResourceNotFoundError`), like removing a project item twice.
   *
   * @param issueNodeId - Node id of the blocked issue
   * @param blockingNodeId - Node id of the issue that blocks it
   * @throws ResourceNotFoundError if the issue is not blocked by `blockingNodeId`
   */
  async removeBlocker(issueNodeId: string, blockingNodeId: string): Promise<void> {
    await this.assertNodesInAllowedRepos([issueNodeId, blockingNodeId]);
    const blockers = await this.listBlockers(issueNodeId);
    if (!blockers.some((blocker) => blocker.id === blockingNodeId)) {
      throw new ResourceNotFoundError(
        ResourceType.RELATIONSHIP,
        `${issueNodeId} blocked by ${blockingNodeId}`
      );
    }
    await this.graphql<RemoveBlockedByResponse>(REMOVE_BLOCKED_BY_MUTATION, {
      input: {
        issueId: issueNodeId,
        blockingIssueId: blockingNodeId,
      },
    });
  }
}
