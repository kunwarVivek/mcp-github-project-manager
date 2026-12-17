import { GitHubApiError } from "../../../domain/errors";
import { MCPErrorCode } from "../../../domain/mcp-types";
import type {
  LinkedRepositoriesPage,
  LinkedRepository,
  LinkedTeam,
  LinkedTeamsPage,
  ProjectLinkingRepository,
} from "../../../domain/project-template-linking-types";
import { ResourceType } from "../../../domain/resource-types";
import type { ProjectItem } from "../../../domain/types";
import { BaseGitHubRepository } from "./BaseRepository";
import { OWNER_NOT_ORGANIZATION } from "./GitHubProjectTemplateRepository";

const ADD_ITEM_MUTATION = `
  mutation($input: AddProjectV2ItemByIdInput!) {
    addProjectV2ItemById(input: $input) {
      item {
        id
        content {
          ... on Issue {
            id
            title
          }
          ... on PullRequest {
            id
            title
          }
        }
      }
    }
  }
`;

/**
 * GitHub's `items.totalCount` is a counter that runs ahead of or behind the nodes it lists (it
 * still counts an item just removed, and items the list hides). What this read enumerated is the
 * truth where it can be checked: a first page with no successor IS the whole board, so its total
 * is its length; a first page with a successor holds at least one more than it lists.
 */
function truthfulTotal(
  counted: number | undefined,
  listed: number,
  pageInfo: { hasNextPage: boolean },
  after: string | undefined
): number {
  if (after !== undefined) return counted ?? listed;
  return pageInfo.hasNextPage ? Math.max(counted ?? 0, listed + 1) : listed;
}

const REMOVE_ITEM_MUTATION = `
  mutation($input: DeleteProjectV2ItemInput!) {
    deleteProjectV2Item(input: $input) {
      deletedItemId
    }
  }
`;

const ARCHIVE_ITEM_MUTATION = `
  mutation($input: ArchiveProjectV2ItemInput!) {
    archiveProjectV2Item(input: $input) {
      item {
        id
        isArchived
      }
    }
  }
`;

const UNARCHIVE_ITEM_MUTATION = `
  mutation($input: UnarchiveProjectV2ItemInput!) {
    unarchiveProjectV2Item(input: $input) {
      item {
        id
        isArchived
      }
    }
  }
`;

/** GitHub refuses a connection `first` above 100. */
const LIST_ITEMS_PAGE_SIZE = 100;

const LIST_ITEMS_QUERY = `
  query($projectId: ID!, $limit: Int!, $after: String) {
    node(id: $projectId) {
      ... on ProjectV2 {
        items(first: $limit, after: $after) {
          totalCount
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            id
            createdAt
            updatedAt
            content {
              ... on Issue {
                id
                title
                __typename
              }
              ... on PullRequest {
                id
                title
                __typename
              }
            }
            fieldValues(first: 20) {
              nodes {
                ... on ProjectV2ItemFieldTextValue {
                  text
                  field {
                    ... on ProjectV2Field {
                      id
                      name
                    }
                  }
                }
                ... on ProjectV2ItemFieldDateValue {
                  date
                  field {
                    ... on ProjectV2Field {
                      id
                      name
                    }
                  }
                }
                ... on ProjectV2ItemFieldNumberValue {
                  number
                  field {
                    ... on ProjectV2Field {
                      id
                      name
                    }
                  }
                }
                ... on ProjectV2ItemFieldSingleSelectValue {
                  name
                  field {
                    ... on ProjectV2SingleSelectField {
                      id
                      name
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

// The repository variables are deliberately not named `owner`/`repo`: the base
// class overwrites those two with the factory's configured repository.
const RESOLVE_REPOSITORY_ID_QUERY = `
  query ResolveRepositoryId($repoOwner: String!, $repoName: String!) {
    repository(owner: $repoOwner, name: $repoName) {
      id
    }
  }
`;

const RESOLVE_TEAM_ID_QUERY = `
  query ResolveTeamId($orgLogin: String!, $teamSlug: String!) {
    organization(login: $orgLogin) {
      team(slug: $teamSlug) {
        id
      }
    }
  }
`;

const LINK_REPOSITORY_MUTATION = `
  mutation LinkProjectV2ToRepository($input: LinkProjectV2ToRepositoryInput!) {
    linkProjectV2ToRepository(input: $input) {
      repository {
        id
        name
        nameWithOwner
        url
        description
      }
    }
  }
`;

const UNLINK_REPOSITORY_MUTATION = `
  mutation UnlinkProjectV2FromRepository($input: UnlinkProjectV2FromRepositoryInput!) {
    unlinkProjectV2FromRepository(input: $input) {
      repository {
        id
      }
    }
  }
`;

const LINK_TEAM_MUTATION = `
  mutation LinkProjectV2ToTeam($input: LinkProjectV2ToTeamInput!) {
    linkProjectV2ToTeam(input: $input) {
      team {
        id
        name
        slug
        description
      }
    }
  }
`;

const UNLINK_TEAM_MUTATION = `
  mutation UnlinkProjectV2FromTeam($input: UnlinkProjectV2FromTeamInput!) {
    unlinkProjectV2FromTeam(input: $input) {
      team {
        id
      }
    }
  }
`;

const LIST_LINKED_REPOSITORIES_QUERY = `
  query ListLinkedRepositories($projectId: ID!, $first: Int!, $after: String) {
    node(id: $projectId) {
      ... on ProjectV2 {
        repositories(first: $first, after: $after) {
          nodes {
            id
            name
            nameWithOwner
            url
            description
          }
          pageInfo {
            hasNextPage
            endCursor
          }
          totalCount
        }
      }
    }
  }
`;

const LIST_LINKED_TEAMS_QUERY = `
  query ListLinkedTeams($projectId: ID!, $first: Int!, $after: String) {
    node(id: $projectId) {
      ... on ProjectV2 {
        owner {
          __typename
          ... on User {
            login
          }
          ... on Organization {
            login
          }
        }
        teams(first: $first, after: $after) {
          nodes {
            id
            name
            slug
            description
          }
          pageInfo {
            hasNextPage
            endCursor
          }
          totalCount
        }
      }
    }
  }
`;

interface ConnectionResponse<T> {
  nodes: T[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  totalCount: number;
}

type ListItemsNode = NonNullable<NonNullable<ListItemsResponse["node"]>["items"]>["nodes"][number];

interface ListItemsResponse {
  node: {
    items: {
      totalCount?: number;
      pageInfo?: { hasNextPage: boolean; endCursor: string | null };
      nodes: Array<{
        id: string;
        createdAt: string;
        updatedAt: string;
        content?: { id: string; title: string; __typename: string };
        fieldValues: {
          nodes: Array<{
            text?: string;
            date?: string;
            number?: number;
            name?: string;
            field: { id: string; name: string };
          }>;
        };
      }>;
    };
  } | null;
}

/** Attempts for `addProjectV2ItemById` when GitHub reports a transient conflict. */
const ADD_ITEM_ATTEMPTS = 3;

/**
 * GraphQL access to project items and project <-> repository/team links. Runs
 * on the shared throttle/retry path of {@link BaseGitHubRepository}.
 */
export class GitHubProjectLinkingRepository
  extends BaseGitHubRepository
  implements ProjectLinkingRepository
{
  /**
   * GitHub intermittently answers "temporary conflict" when concurrent project
   * mutations race (an item being added/updated by the auto-reclaim scheduler
   * or another client). Retry briefly before surfacing the error.
   */
  async addItem(
    projectId: string,
    contentId: string
  ): Promise<{ itemId: string; contentId: string }> {
    let lastError: unknown;
    for (let attempt = 0; attempt < ADD_ITEM_ATTEMPTS; attempt++) {
      try {
        const response = await this.graphql<{
          addProjectV2ItemById: { item: { id: string; content: { id: string; title: string } } };
        }>(ADD_ITEM_MUTATION, { input: { projectId, contentId } });
        const item = response.addProjectV2ItemById.item;
        return { itemId: item.id, contentId: item.content.id };
      } catch (error) {
        lastError = error;
        const message = String((error as Error)?.message ?? error);
        if (!/temporary conflict/i.test(message) && !/try again/i.test(message)) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
    throw lastError;
  }

  async removeItem(projectId: string, itemId: string): Promise<void> {
    await this.graphql(REMOVE_ITEM_MUTATION, { input: { projectId, itemId } });
  }

  async archiveItem(projectId: string, itemId: string): Promise<void> {
    await this.graphql(ARCHIVE_ITEM_MUTATION, { input: { projectId, itemId } });
  }

  async unarchiveItem(projectId: string, itemId: string): Promise<void> {
    await this.graphql(UNARCHIVE_ITEM_MUTATION, { input: { projectId, itemId } });
  }

  /**
   * Up to `limit` items, read in pages of at most GitHub's 100-node connection cap
   * (a larger `first` is refused with EXCESSIVE_PAGINATION).
   */
  async listItems(projectId: string, limit: number): Promise<ProjectItem[]> {
    const items: ProjectItem[] = [];
    let after: string | null = null;
    while (items.length < limit) {
      const page = await this.listItemsPage(projectId, {
        limit: Math.min(LIST_ITEMS_PAGE_SIZE, limit - items.length),
        after: after ?? undefined,
      });
      items.push(...page.nodes);
      if (!page.pageInfo.hasNextPage || !page.pageInfo.endCursor) break;
      after = page.pageInfo.endCursor;
    }
    return items;
  }

  /**
   * ONE page of a project's items as a connection page. `after` is the
   * `endCursor` of the previous page. An unknown project is an empty, complete page.
   */
  async listItemsPage(
    projectId: string,
    options: { limit: number; after?: string }
  ): Promise<{
    nodes: ProjectItem[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    totalCount: number;
  }> {
    const response = await this.graphql<ListItemsResponse>(LIST_ITEMS_QUERY, {
      projectId,
      limit: options.limit,
      after: options.after ?? null,
    });
    const items = response.node?.items;
    if (!items?.nodes) {
      return { nodes: [], pageInfo: { hasNextPage: false, endCursor: null }, totalCount: 0 };
    }
    const nodes = this.mapItems(projectId, items.nodes);
    const pageInfo = items.pageInfo ?? { hasNextPage: false, endCursor: null };
    return {
      nodes,
      pageInfo,
      totalCount: truthfulTotal(items.totalCount, nodes.length, pageInfo, options.after),
    };
  }

  private mapItems(projectId: string, nodes: ListItemsNode[]): ProjectItem[] {
    return nodes.map((item) => {
      const fieldValues: Record<string, unknown> = {};
      const fieldValuesByName: Record<string, unknown> = {};
      for (const fieldValue of item.fieldValues?.nodes ?? []) {
        if (!fieldValue?.field) continue;
        const { id: fieldId, name: fieldName } = fieldValue.field;
        let value: unknown;
        if ("text" in fieldValue) {
          value = fieldValue.text;
        } else if ("date" in fieldValue) {
          value = fieldValue.date;
        } else if ("number" in fieldValue) {
          value = fieldValue.number;
        } else if ("name" in fieldValue) {
          value = fieldValue.name;
        } else {
          continue;
        }
        fieldValues[fieldId] = value;
        if (fieldName) fieldValuesByName[fieldName] = value;
      }

      let contentType = ResourceType.ISSUE;
      if (item.content?.__typename) {
        contentType =
          item.content.__typename === "Issue" ? ResourceType.ISSUE : ResourceType.PULL_REQUEST;
      }

      return {
        id: item.id,
        contentId: item.content?.id || "",
        title: item.content?.title,
        contentType,
        projectId,
        fieldValues,
        fieldValuesByName,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
      };
    });
  }

  async linkRepository(projectId: string, owner: string, repo: string): Promise<LinkedRepository> {
    const repositoryId = await this.resolveRepositoryId(owner, repo);
    const response = await this.graphql<{
      linkProjectV2ToRepository: { repository: LinkedRepository };
    }>(LINK_REPOSITORY_MUTATION, { input: { projectId, repositoryId } });
    const linked = response.linkProjectV2ToRepository.repository;
    return {
      id: linked.id,
      name: linked.name,
      nameWithOwner: linked.nameWithOwner,
      url: linked.url,
      description: linked.description,
    };
  }

  async unlinkRepository(projectId: string, owner: string, repo: string): Promise<void> {
    const repositoryId = await this.resolveRepositoryId(owner, repo);
    await this.graphql(UNLINK_REPOSITORY_MUTATION, { input: { projectId, repositoryId } });
  }

  async linkTeam(projectId: string, org: string, teamSlug: string): Promise<LinkedTeam> {
    const teamId = await this.resolveTeamId(org, teamSlug);
    const response = await this.graphql<{ linkProjectV2ToTeam: { team: LinkedTeam } }>(
      LINK_TEAM_MUTATION,
      { input: { projectId, teamId } }
    );
    const team = response.linkProjectV2ToTeam.team;
    return { id: team.id, name: team.name, slug: team.slug, description: team.description };
  }

  async unlinkTeam(projectId: string, org: string, teamSlug: string): Promise<void> {
    const teamId = await this.resolveTeamId(org, teamSlug);
    await this.graphql(UNLINK_TEAM_MUTATION, { input: { projectId, teamId } });
  }

  async listRepositories(params: {
    projectId: string;
    first: number;
    after?: string;
  }): Promise<LinkedRepositoriesPage> {
    const response = await this.graphql<{
      node: { repositories: ConnectionResponse<LinkedRepository> } | null;
    }>(LIST_LINKED_REPOSITORIES_QUERY, params);

    if (!response.node) {
      throw new Error(`Project ${params.projectId} not found`);
    }

    const repos = response.node.repositories;
    return {
      repositories: repos.nodes.map((repo) => ({
        id: repo.id,
        name: repo.name,
        nameWithOwner: repo.nameWithOwner,
        url: repo.url,
        description: repo.description,
      })),
      pageInfo: {
        hasNextPage: repos.pageInfo.hasNextPage,
        endCursor: repos.pageInfo.endCursor,
      },
      totalCount: repos.totalCount,
    };
  }

  async listTeams(params: {
    projectId: string;
    first: number;
    after?: string;
  }): Promise<LinkedTeamsPage> {
    const response = await this.graphql<{
      node: {
        owner?: { __typename: string; login?: string };
        teams: ConnectionResponse<LinkedTeam>;
      } | null;
    }>(LIST_LINKED_TEAMS_QUERY, params);

    if (!response.node) {
      throw new Error(`Project ${params.projectId} not found`);
    }
    // Teams exist only for organizations: a user-owned project is a refusal, not an empty list.
    const owner = response.node.owner;
    if (owner && owner.__typename !== "Organization") {
      throw new GitHubApiError(
        `Validation error: the owner of project ${params.projectId} is ${owner.login ? `'${owner.login}', ` : ""}not an organization. Teams can be linked only to organization projects.`,
        422,
        "VALIDATION_FAILED",
        MCPErrorCode.VALIDATION_ERROR,
        { reason: OWNER_NOT_ORGANIZATION, login: owner.login }
      );
    }

    const teams = response.node.teams;
    return {
      teams: teams.nodes.map((team) => ({
        id: team.id,
        name: team.name,
        slug: team.slug,
        description: team.description,
      })),
      pageInfo: {
        hasNextPage: teams.pageInfo.hasNextPage,
        endCursor: teams.pageInfo.endCursor,
      },
      totalCount: teams.totalCount,
    };
  }

  /** Linking mutations need node IDs, not owner/name strings. */
  private async resolveRepositoryId(owner: string, repo: string): Promise<string> {
    const response = await this.graphql<{ repository: { id: string } | null }>(
      RESOLVE_REPOSITORY_ID_QUERY,
      { repoOwner: owner, repoName: repo }
    );
    if (!response.repository) {
      throw new Error(`Repository ${owner}/${repo} not found`);
    }
    return response.repository.id;
  }

  /** Linking mutations need node IDs, not org/slug strings. */
  private async resolveTeamId(orgLogin: string, teamSlug: string): Promise<string> {
    const response = await this.graphql<{
      organization: { team: { id: string } | null } | null;
    }>(RESOLVE_TEAM_ID_QUERY, { orgLogin, teamSlug });
    if (!response.organization) {
      throw new Error(`Organization ${orgLogin} not found`);
    }
    if (!response.organization.team) {
      throw new Error(`Team ${teamSlug} not found in organization ${orgLogin}`);
    }
    return response.organization.team.id;
  }
}
