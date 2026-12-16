import type { IssueTypeDefinition } from "../../../domain/types";
import { BaseGitHubRepository } from "./BaseRepository";

// ============================================================================
// GraphQL Queries and Mutations
//
// GitHub's native issue types. The schema was verified against the live
// API (2026-10-21, catalogue field 2026-12-16):
//
//   Issue.issueType: IssueType
//   IssueType { id: ID!, name: String!, color: IssueTypeColor!,
//                description: String, isEnabled: Boolean! }
//   Repository.issueTypes(first, after, ...): IssueTypeConnection
//   Mutation.updateIssueIssueType(input: UpdateIssueIssueTypeInput!)
//     : UpdateIssueIssueTypePayload
//
//   UpdateIssueIssueTypeInput { issueId: ID!, issueTypeId: ID }
//
// The catalogue is read from the repository (`Repository.issueTypes`), which
// resolves the owner's types for organization and user-owned repositories
// alike (verified on a user-owned repository: Task, Bug, Feature).
// ============================================================================

const LIST_ISSUE_TYPES_QUERY = `
  query ListIssueTypes($owner: String!, $repo: String!, $first: Int!) {
    repository(owner: $owner, name: $repo) {
      issueTypes(first: $first) {
        nodes {
          id
          name
          color
          description
          isEnabled
        }
      }
    }
  }
`;

const GET_ISSUE_TYPE_QUERY = `
  query GetIssueType($issueId: ID!) {
    node(id: $issueId) {
      ... on Issue {
        id
        number
        issueType {
          id
          name
          color
          description
          isEnabled
        }
      }
    }
  }
`;

const UPDATE_ISSUE_TYPE_MUTATION = `
  mutation UpdateIssueIssueType($input: UpdateIssueIssueTypeInput!) {
    updateIssueIssueType(input: $input) {
      issue {
        id
        number
        issueType {
          id
          name
          color
          description
          isEnabled
        }
      }
    }
  }
`;

// ============================================================================
// Response Types
// ============================================================================

interface GitHubIssueType {
  id: string;
  name: string;
  color: string;
  description: string | null;
  isEnabled: boolean;
}

interface ListIssueTypesResponse {
  repository: {
    issueTypes: { nodes: GitHubIssueType[] } | null;
  } | null;
}

interface GetIssueTypeResponse {
  node: {
    id: string;
    number: number;
    issueType: GitHubIssueType | null;
  } | null;
}

interface UpdateIssueTypeResponse {
  updateIssueIssueType: {
    issue: {
      id: string;
      number: number;
      issueType: GitHubIssueType | null;
    } | null;
  } | null;
}

// ============================================================================
// Repository Implementation
// ============================================================================

/**
 * Repository for GitHub's native issue types.
 *
 * Issue types are native-only: there is no label emulation.
 */
export class GitHubIssueTypeRepository extends BaseGitHubRepository {
  /**
   * The issue type catalogue of the repository's owner (organization or user).
   */
  async listIssueTypes(): Promise<IssueTypeDefinition[]> {
    const response = await this.graphql<ListIssueTypesResponse>(LIST_ISSUE_TYPES_QUERY, {
      owner: this.owner,
      repo: this.repo,
      first: 100,
    });

    const nodes = response.repository?.issueTypes?.nodes ?? [];
    return nodes.map((node) => this.mapIssueType(node));
  }

  /** The native issue type of an issue; `null` when it has none. */
  async getIssueType(issueNodeId: string): Promise<IssueTypeDefinition | null> {
    const response = await this.graphql<GetIssueTypeResponse>(GET_ISSUE_TYPE_QUERY, {
      issueId: issueNodeId,
    });

    if (!response.node) {
      throw new Error(`Issue with ID ${issueNodeId} not found`);
    }

    return response.node.issueType ? this.mapIssueType(response.node.issueType) : null;
  }

  /**
   * Sets the native issue type of an issue.
   *
   * @param issueNodeId - Node id of the issue
   * @param issueTypeId - Node id of the issue type (`IT_...`); `null` clears it
   */
  async setIssueType(
    issueNodeId: string,
    issueTypeId: string | null
  ): Promise<IssueTypeDefinition | null> {
    const response = await this.graphql<UpdateIssueTypeResponse>(UPDATE_ISSUE_TYPE_MUTATION, {
      input: {
        issueId: issueNodeId,
        issueTypeId,
      },
    });

    const issue = response.updateIssueIssueType?.issue;
    if (!issue) {
      throw new Error(`Issue with ID ${issueNodeId} not found`);
    }

    return issue.issueType ? this.mapIssueType(issue.issueType) : null;
  }

  /** Map GitHub's issue type onto the domain type. */
  private mapIssueType(githubType: GitHubIssueType): IssueTypeDefinition {
    return {
      id: githubType.id,
      name: githubType.name,
      color: githubType.color,
      description: githubType.description ?? undefined,
      isEnabled: githubType.isEnabled,
    };
  }
}
