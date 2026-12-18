import { UnknownIssueTypeError } from "../../../domain/errors";
import type {
  CreateIssue,
  Issue,
  IssueDependency,
  IssueId,
  IssueListFilters,
  IssuePage,
  IssueProjectMembership,
  IssueRepository,
  IssueTypeDefinition,
  MilestoneId,
} from "../../../domain/types";
import { type ConnectionPage, collectConnection } from "../util/paginate";
import { BaseGitHubRepository } from "./BaseRepository";
import {
  GitHubIssueDependencyRepository,
  type IssueEdgeNode,
} from "./GitHubIssueDependencyRepository";
import { GitHubIssueTypeRepository } from "./GitHubIssueTypeRepository";

/**
 * The issue fields every deployment has.
 */
const ISSUE_CORE_FIELDS = `
  id
  number
  title
  body
  state
  createdAt
  updatedAt
  assignees(first: 100) {
    nodes {
      login
    }
    pageInfo {
      hasNextPage
    }
  }
  labels(first: 100) {
    nodes {
      name
    }
    pageInfo {
      hasNextPage
    }
  }
  milestone {
    id
  }
`;

/**
 * GitHub's native issue capabilities.
 *
 * The schema was verified against the live API (2026-10-21):
 * `Issue.issueType: IssueType`, `Issue.blockedBy: IssueConnection!`,
 * `Issue.blocking: IssueConnection!` and
 * `Issue.projectItems(includeArchived: Boolean, ...): ProjectV2ItemConnection`.
 *
 * github.com only (ADR 023): the fields are always selected, and a schema
 * error surfaces instead of degrading the read.
 */
const ISSUE_NATIVE_FIELDS = `
  issueType {
    id
    name
  }
  blockedBy(first: 100) {
    nodes {
      id
      number
      title
      state
    }
    pageInfo {
      hasNextPage
    }
  }
  blocking(first: 100) {
    nodes {
      id
      number
      title
      state
    }
    pageInfo {
      hasNextPage
    }
  }
  projectItems(includeArchived: true, first: 100) {
    nodes {
      id
      project {
        id
        number
        title
      }
    }
    pageInfo {
      hasNextPage
    }
  }
`;

interface GitHubIssue {
  id: string;
  number: number;
  title: string;
  body: string | null;
  state: "OPEN" | "CLOSED";
  createdAt: string;
  updatedAt: string;
  closedAt?: string | null;
  assignees: {
    nodes: Array<{
      login: string;
    }>;
    pageInfo?: { hasNextPage: boolean };
  };
  labels: {
    nodes: Array<{
      name: string;
    }>;
    pageInfo?: { hasNextPage: boolean };
  };
  milestone: {
    id: string;
  } | null;
  /** Native issue capabilities. */
  issueType?: {
    id: string;
    name: string;
  } | null;
  blockedBy?: {
    nodes: IssueEdgeNode[];
    pageInfo?: { hasNextPage: boolean };
  } | null;
  blocking?: {
    nodes: IssueEdgeNode[];
    pageInfo?: { hasNextPage: boolean };
  } | null;
  projectItems?: {
    nodes: Array<{
      id: string;
      project: {
        id: string;
        number: number;
        title: string;
      };
    }>;
    pageInfo?: { hasNextPage: boolean };
  } | null;
}

interface CreateIssueResponse {
  createIssue: {
    issue: GitHubIssue;
  };
}

interface UpdateIssueResponse {
  updateIssue: {
    issue: GitHubIssue;
  };
}

interface GetIssueResponse {
  repository: {
    issue: GitHubIssue | null;
  };
}

interface IssueConnection {
  totalCount: number;
  /** The search connection stopped at GitHub's 1000-result cap with more matches than it served. */
  capped?: boolean;
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: GitHubIssue[];
}

interface ListIssuesResponse {
  repository: {
    issues: IssueConnection;
  } | null;
}

/** Most issues one `findPage` call returns (the pagination cap of one connection scan). */
const MAX_ISSUE_LIST_LIMIT = 1000;

/**
 * The projects an issue is a member of.
 *
 * `Issue.projectItems(includeArchived: true)` is GitHub's reverse
 * membership: it answers "which projects is this issue in?".
 */
const GET_PROJECT_MEMBERSHIP_QUERY = `
  query GetIssueProjectMembership($issueId: ID!, $after: String) {
    node(id: $issueId) {
      ... on Issue {
        id
        number
        projectItems(includeArchived: true, first: 100, after: $after) {
          nodes {
            id
            project {
              id
              number
              title
            }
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

interface GetProjectMembershipResponse {
  node: {
    id: string;
    number: number;
    projectItems: ConnectionPage<{
      id: string;
      project: {
        id: string;
        number: number;
        title: string;
      };
    }> | null;
  } | null;
}

/** An issue, addressed by its node id and its number. */
interface IssueRef {
  nodeId: string;
  number: number;
}

export class GitHubIssueRepository extends BaseGitHubRepository implements IssueRepository {
  private readonly dependencies = new GitHubIssueDependencyRepository(this.octokit, this.config);
  private readonly issueTypes = new GitHubIssueTypeRepository(this.octokit, this.config);

  private mapGitHubIssueToIssue(githubIssue: GitHubIssue): Issue {
    const truncated = (
      [
        ["assignees", githubIssue.assignees],
        ["labels", githubIssue.labels],
        ["blockedBy", githubIssue.blockedBy],
        ["blocking", githubIssue.blocking],
        ["projectItems", githubIssue.projectItems],
      ] as const
    )
      .filter(([, connection]) => connection?.pageInfo?.hasNextPage)
      .map(([name]) => name);
    if (truncated.length > 0) {
      this.logger.warn(
        `Issue #${githubIssue.number} has more than 100 ${truncated.join(", ")}; the result is truncated`
      );
    }

    return {
      id: githubIssue.id,
      number: parseInt(githubIssue.number.toString(), 10),
      title: githubIssue.title,
      description: githubIssue.body || "",
      status: githubIssue.state === "OPEN" ? "open" : "closed",
      assignees: githubIssue.assignees.nodes.map((node) => node.login),
      labels: githubIssue.labels.nodes.map((node) => node.name),
      milestoneId: githubIssue.milestone?.id,
      createdAt: githubIssue.createdAt,
      updatedAt: githubIssue.updatedAt,
      url: `https://github.com/${this.owner}/${this.repo}/issues/${githubIssue.number}`,
      issueTypeName: githubIssue.issueType?.name,
      issueTypeId: githubIssue.issueType?.id,
      blockedBy: githubIssue.blockedBy?.nodes.map((node) => node.number),
      blocking: githubIssue.blocking?.nodes.map((node) => node.number),
      projectIds: githubIssue.projectItems?.nodes.map((node) => node.project.id),
    };
  }

  async create(data: CreateIssue): Promise<Issue> {
    const mutation = `
      mutation($input: CreateIssueInput!) {
        createIssue(input: $input) {
          issue {
            id
            number
            title
            body
            state
            createdAt
            updatedAt
            assignees(first: 100) {
              nodes {
                login
              }
            }
            labels(first: 100) {
              nodes {
                name
              }
            }
            milestone {
              id
            }
          }
        }
      }
    `;

    // createIssue requires the repository node ID (e.g. 'R_kgDO...'), not the
    // configured repo name — resolve it first. Labels are passed as names
    // (e.g. 'bug', 'priority:medium'); the mutation requires label node IDs,
    // so resolve each name to its ID and skip labels that don't exist.
    const repositoryId = await this.resolveRepositoryNodeId(this.owner, this.repo);
    const labelIds = data.labels ? await this.resolveLabelNodeIds(data.labels) : undefined;
    // assigneeIds are user node IDs too — resolve logins; undefined stays undefined.
    const assigneeIds = data.assignees ? await this.resolveUserNodeIds(data.assignees) : undefined;

    const response = await this.graphql<CreateIssueResponse>(mutation, {
      input: {
        repositoryId,
        title: data.title,
        body: data.description,
        assigneeIds,
        labelIds,
        milestoneId: data.milestoneId,
      },
    });

    return this.mapGitHubIssueToIssue(response.createIssue.issue);
  }

  async update(
    id: IssueId,
    data: Partial<Omit<Issue, "milestoneId">> & { milestoneId?: MilestoneId | null }
  ): Promise<Issue> {
    // GraphQL updateIssue needs the node ID (e.g. "I_kwDO...").
    // Callers may pass a numeric string (issue number) — resolve it first.
    const nodeId = await this.resolveNodeId(id);

    // The native issue fields come back with the updated issue, so the
    // caller sees the same view as after a read.
    const mutation = `
      mutation($input: UpdateIssueInput!) {
        updateIssue(input: $input) {
          issue {
            ${ISSUE_CORE_FIELDS}
            ${ISSUE_NATIVE_FIELDS}
          }
        }
      }
    `;

    // updateIssue accepts labelIds (node IDs); resolve label names first
    // Undefined must stay undefined: an empty list would clear all labels.
    const labelIds = data.labels ? await this.resolveLabelNodeIds(data.labels) : undefined;
    // Undefined must stay undefined: an empty list would clear all assignees.
    const assigneeIds = data.assignees ? await this.resolveUserNodeIds(data.assignees) : undefined;

    const response = await this.graphql<UpdateIssueResponse>(mutation, {
      input: {
        id: nodeId,
        title: data.title,
        body: data.description,
        // Only touch the state when the caller asked for one: editing a closed
        // issue's labels must not re-open it.
        state:
          data.status === undefined
            ? undefined
            : (data.status.toUpperCase() as GitHubIssue["state"]),
        assigneeIds,
        labelIds,
        milestoneId: data.milestoneId,
      },
    });

    return this.mapGitHubIssueToIssue(response.updateIssue.issue);
  }

  async delete(id: IssueId): Promise<void> {
    await this.update(id, { status: "closed" });
  }

  /** Resolve any issue ID format to its GraphQL node ID. */
  private async resolveNodeId(id: IssueId): Promise<string> {
    const parsed = parseInt(id, 10);
    if (Number.isNaN(parsed) || String(parsed) !== id) {
      // Already a node ID: it names its repository implicitly, so check the allow-list.
      await this.assertNodesInAllowedRepos([id]);
      return id;
    }
    // Numeric — look up the issue to get the node ID
    const issue = await this.findByNumber(parsed);
    if (!issue) throw new Error(`Issue not found: ${id}`);
    return issue.id;
  }

  async findById(id: IssueId): Promise<Issue | null> {
    const issueNumber = parseInt(id, 10);

    // If id is a numeric string (e.g. "42"), query by issue number.
    // If id is a node ID (e.g. "I_kwDOTxNJaM8..."), query by node ID.
    if (!Number.isNaN(issueNumber) && String(issueNumber) === id) {
      return this.findByNumber(issueNumber);
    }
    return this.findByNodeId(id);
  }

  private async findByNumber(number: number): Promise<Issue | null> {
    const response = await this.graphql<GetIssueResponse>(
      `
      query($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
          issue(number: $number) {
            ${ISSUE_CORE_FIELDS}
            ${ISSUE_NATIVE_FIELDS}
          }
        }
      }
    `,
      {
        owner: this.owner,
        repo: this.repo,
        number,
      }
    );

    const issue = response.repository.issue;
    if (!issue) return null;

    return this.mapGitHubIssueToIssue(issue);
  }

  private async findByNodeId(nodeId: string): Promise<Issue | null> {
    const response = await this.graphql<{ node: GitHubIssue | null }>(
      `
      query($id: ID!) {
        node(id: $id) {
          ... on Issue {
            ${ISSUE_CORE_FIELDS}
            ${ISSUE_NATIVE_FIELDS}
          }
        }
      }
    `,
      { id: nodeId }
    );
    if (!response.node) return null;

    return this.mapGitHubIssueToIssue(response.node);
  }

  async findAll(): Promise<Issue[]> {
    return this.collectIssues({}, "Issues");
  }

  async findByMilestone(milestoneId: string): Promise<Issue[]> {
    // `IssueFilters` has no `milestoneId` field — GitHub filters either by the
    // milestone's database id (`milestone`) or by its number
    // (`milestoneNumber`). The milestone id in this domain is the node id, so
    // the number is resolved first.
    const milestoneNumber = await this.resolveMilestoneNumber(milestoneId);
    if (milestoneNumber === null) {
      return [];
    }

    return this.collectIssues(
      { filterBy: { milestoneNumber: String(milestoneNumber) } },
      `Issues of milestone ${milestoneId}`
    );
  }

  /**
   * One filtered, ordered page of issues, with the total number that match.
   *
   * The filters run on GitHub (`states`, `labels`, `filterBy`), so the result
   * is right for repositories of any size. Pages are followed up to
   * `filters.limit` (capped at {@link MAX_ISSUE_LIST_LIMIT}); `truncated` is
   * true when more issues match than were returned.
   */
  async findPage(filters: IssueListFilters = {}): Promise<IssuePage> {
    const limit = Math.min(Math.max(1, filters.limit ?? 30), MAX_ISSUE_LIST_LIMIT);
    const variables = await this.listVariables(filters);
    if (variables === null) return { issues: [], totalCount: 0, truncated: false };

    const nodes: GitHubIssue[] = [];
    let totalCount = 0;
    let after: string | null = null;
    while (nodes.length < limit) {
      const connection: IssueConnection | undefined = await this.queryIssuePage(
        variables,
        after,
        Math.min(100, limit - nodes.length)
      );
      if (!connection) break;
      totalCount = connection.totalCount;
      nodes.push(...connection.nodes);
      if (!connection.pageInfo.hasNextPage || !connection.pageInfo.endCursor) break;
      after = connection.pageInfo.endCursor;
    }

    const issues = nodes.slice(0, limit).map((issue) => this.mapGitHubIssueToIssue(issue));
    return { issues, totalCount, truncated: totalCount > issues.length };
  }

  /**
   * ONE page of filtered, ordered issues as a GraphQL connection page: the
   * building block of the cursor-paged `list` action. `after` is the
   * `endCursor` of the previous page; the filters are the ones of
   * {@link findPage} and run on GitHub. A milestone that does not exist
   * matches nothing (an empty, complete page).
   */
  async findIssuePage(
    filters: Omit<IssueListFilters, "limit"> & { limit: number; after?: string }
  ): Promise<{
    nodes: Issue[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    totalCount: number;
    capped?: boolean;
  }> {
    const variables = await this.listVariables(filters);
    if (variables === null) {
      return { nodes: [], pageInfo: { hasNextPage: false, endCursor: null }, totalCount: 0 };
    }
    const connection = await this.queryIssuePage(
      variables,
      filters.after ?? null,
      Math.min(Math.max(1, filters.limit), 100)
    );
    if (!connection) {
      return { nodes: [], pageInfo: { hasNextPage: false, endCursor: null }, totalCount: 0 };
    }
    return {
      nodes: connection.nodes.map((issue) => this.mapGitHubIssueToIssue(issue)),
      pageInfo: connection.pageInfo,
      totalCount: connection.totalCount,
      ...(connection.capped ? { capped: true } : {}),
    };
  }

  /**
   * The GraphQL variables of an issue listing; `null` when the milestone filter
   * names a milestone that does not exist (nothing can match).
   */
  private async listVariables(filters: IssueListFilters): Promise<Record<string, unknown> | null> {
    // GraphQL `IssueFilters`: `null` means "has none", `*` means "has any".
    // Callers use the REST-style words `none` / `*` for the same filters.
    // Several labels go through the search connection, which resolves the milestone itself.
    if (filters.labels && filters.labels.length > 1) {
      const searchQuery = await this.buildLabelSearchQuery(filters, filters.state ?? "open");
      return searchQuery === null ? null : { searchQuery };
    }
    const filterBy: Record<string, string | null> = {};
    if (filters.assignee) {
      filterBy.assignee = filters.assignee === "none" ? null : filters.assignee;
    }
    if (filters.milestoneId === "none" || filters.milestoneId === "*") {
      filterBy.milestoneNumber = filters.milestoneId === "none" ? null : "*";
    } else if (filters.milestoneId) {
      const milestoneNumber = await this.resolveMilestoneNumber(filters.milestoneId);
      if (milestoneNumber === null) return null;
      filterBy.milestoneNumber = String(milestoneNumber);
    }

    const state = filters.state ?? "open";
    // The issues connection treats `labels` as any-of, but the filter is documented
    // (and expected) as all-of: several labels go through the search connection,
    // which ANDs repeated `label:` qualifiers and counts the matches itself (see above).
    return {
      states: state === "all" ? null : [state === "closed" ? "CLOSED" : "OPEN"],
      labels: filters.labels && filters.labels.length > 0 ? filters.labels : null,
      filterBy: Object.keys(filterBy).length > 0 ? filterBy : null,
      orderBy: {
        field: filters.sort === "updated" ? "UPDATED_AT" : "CREATED_AT",
        direction: filters.direction === "asc" ? "ASC" : "DESC",
      },
    };
  }

  /** The search string equivalent of an issue listing filtered by several labels. */
  private async buildLabelSearchQuery(
    filters: IssueListFilters,
    state: "open" | "closed" | "all"
  ): Promise<string | null> {
    const quote = (value: string) => `"${value.replace(/["\\]/g, "\\$&")}"`;
    const parts = [`repo:${this.owner}/${this.repo}`, "is:issue"];
    if (state !== "all") parts.push(`state:${state}`);
    for (const label of filters.labels ?? []) parts.push(`label:${quote(label)}`);
    if (filters.assignee) {
      parts.push(
        filters.assignee === "none" ? "no:assignee" : `assignee:${quote(filters.assignee)}`
      );
    }
    if (filters.milestoneId === "none") parts.push("no:milestone");
    else if (filters.milestoneId === "*") parts.push("has:milestone");
    else if (filters.milestoneId) {
      // The search qualifier takes the milestone's title, not its number or node id.
      const number = await this.resolveMilestoneNumber(filters.milestoneId);
      if (number === null) return null;
      const response = await this.graphql<{
        repository: { milestone: { title: string } | null } | null;
      }>(
        `
          query($owner: String!, $repo: String!, $number: Int!) {
            repository(owner: $owner, name: $repo) {
              milestone(number: $number) {
                title
              }
            }
          }
        `,
        { owner: this.owner, repo: this.repo, number }
      );
      const title = response.repository?.milestone?.title;
      if (!title) return null;
      parts.push(`milestone:${quote(title)}`);
    }
    const field = filters.sort === "updated" ? "updated" : "created";
    parts.push(`sort:${field}-${filters.direction === "asc" ? "asc" : "desc"}`);
    return parts.join(" ");
  }

  /** Every issue that matches `variables`, following cursors (bounded by MAX_CONNECTION_PAGES). */
  private async collectIssues(
    variables: Record<string, unknown>,
    description: string
  ): Promise<Issue[]> {
    const nodes = await collectConnection<GitHubIssue>(
      (after) => this.queryIssuePage(variables, after, 100),
      this.logger,
      `${description} of ${this.owner}/${this.repo}`
    );
    return nodes.map((issue) => this.mapGitHubIssueToIssue(issue));
  }

  private async queryIssuePage(
    variables: Record<string, unknown>,
    after: string | null,
    first: number
  ): Promise<IssueConnection | undefined> {
    if (typeof variables.searchQuery === "string") {
      return this.querySearchPage(variables.searchQuery, after, first);
    }
    const query = `
      query($owner: String!, $repo: String!, $first: Int!, $after: String, $states: [IssueState!], $labels: [String!], $filterBy: IssueFilters, $orderBy: IssueOrder) {
        repository(owner: $owner, name: $repo) {
          issues(first: $first, after: $after, states: $states, labels: $labels, filterBy: $filterBy, orderBy: $orderBy) {
            totalCount
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              id
              number
              title
              body
              state
              createdAt
              updatedAt
              assignees(first: 100) {
                nodes {
                  login
                }
              }
              labels(first: 100) {
                nodes {
                  name
                }
              }
              milestone {
                id
              }
            }
          }
        }
      }
    `;

    const response = await this.graphql<ListIssuesResponse>(query, {
      owner: this.owner,
      repo: this.repo,
      first,
      after,
      orderBy: { field: "CREATED_AT", direction: "DESC" },
      ...variables,
    });
    return response.repository?.issues;
  }

  private async querySearchPage(
    searchQuery: string,
    after: string | null,
    first: number
  ): Promise<IssueConnection | undefined> {
    const query = `
      query($searchQuery: String!, $first: Int!, $after: String) {
        search(query: $searchQuery, type: ISSUE, first: $first, after: $after) {
          issueCount
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            ... on Issue {
              id
              number
              title
              body
              state
              createdAt
              updatedAt
              assignees(first: 100) {
                nodes {
                  login
                }
              }
              labels(first: 100) {
                nodes {
                  name
                }
              }
              milestone {
                id
              }
            }
          }
        }
      }
    `;
    const response = await this.graphql<{
      search: Omit<IssueConnection, "totalCount"> & { issueCount: number };
    }>(query, { searchQuery, first, after });
    const { issueCount, pageInfo, nodes } = response.search;
    return {
      totalCount: issueCount,
      pageInfo,
      nodes: nodes.filter((node) => node?.id),
      ...(issueCount > 1000 && !pageInfo.hasNextPage ? { capped: true } : {}),
    };
  }

  /**
   * The number of a milestone, from its node id.
   *
   * `null` when the milestone does not exist (or is not visible).
   */
  private async resolveMilestoneNumber(milestoneId: string): Promise<number | null> {
    // A digit-only value is the milestone number (what manage_milestones
    // returns); only a node id needs a lookup.
    if (/^\d+$/.test(milestoneId)) return Number(milestoneId);

    const query = `
      query($id: ID!) {
        node(id: $id) {
          ... on Milestone {
            number
          }
        }
      }
    `;

    const response = await this.graphql<{ node: { number: number } | null }>(query, {
      id: milestoneId,
    });

    return response.node?.number ?? null;
  }

  // =========================================================================
  // Native issue dependencies — GitHub's "blocked by" edges
  // =========================================================================

  /** The issues that block the given issue (GitHub's native `blockedBy` edges). */
  async listBlockers(id: IssueId): Promise<IssueDependency[]> {
    const issue = await this.resolveIssueRef(id);
    const edges = await this.dependencies.listBlockers(issue.nodeId);
    return edges.map((edge) => ({
      issueId: issue.nodeId,
      issueNumber: issue.number,
      blockingIssueId: edge.id,
      blockingIssueNumber: edge.number,
      title: edge.title,
      state: edge.state,
    }));
  }

  /** The issues the given issue blocks (GitHub's native `blocking` edges). */
  async listBlocking(id: IssueId): Promise<IssueDependency[]> {
    const issue = await this.resolveIssueRef(id);
    const edges = await this.dependencies.listBlocking(issue.nodeId);
    return edges.map((edge) => ({
      issueId: edge.id,
      issueNumber: edge.number,
      blockingIssueId: issue.nodeId,
      blockingIssueNumber: issue.number,
      title: edge.title,
      state: edge.state,
    }));
  }

  /** Makes the given issue blocked by another one (native `addBlockedBy`). */
  async addBlocker(id: IssueId, blockingIssueId: IssueId): Promise<IssueDependency> {
    const issue = await this.resolveIssueRef(id);
    const blocker = await this.resolveIssueRef(blockingIssueId);
    const edge = await this.dependencies.addBlocker(issue.nodeId, blocker.nodeId);
    return {
      issueId: issue.nodeId,
      issueNumber: issue.number,
      blockingIssueId: edge.id,
      blockingIssueNumber: edge.number,
      title: edge.title,
      state: edge.state,
    };
  }

  /** Removes a "blocked by" edge (native `removeBlockedBy`). */
  async removeBlocker(id: IssueId, blockingIssueId: IssueId): Promise<void> {
    const issue = await this.resolveIssueRef(id);
    const blocker = await this.resolveIssueRef(blockingIssueId);
    await this.dependencies.removeBlocker(issue.nodeId, blocker.nodeId);
  }

  // =========================================================================
  // Native issue types
  // =========================================================================

  /** The issue type catalogue of the repository's owner (organization or user). */
  async listIssueTypes(): Promise<IssueTypeDefinition[]> {
    return this.issueTypes.listIssueTypes();
  }

  /** The native issue type of an issue; `null` when it has none. */
  async getIssueType(id: IssueId): Promise<IssueTypeDefinition | null> {
    const issue = await this.resolveIssueRef(id);
    return this.issueTypes.getIssueType(issue.nodeId);
  }

  /**
   * Sets the native issue type of an issue.
   *
   * Native-only: an unknown type throws `UnknownIssueTypeError` (carrying the
   * available types) before anything is written; no label is ever created.
   *
   * @param issueType - An issue type node id (`IT_...`) or a type name.
   */
  async setIssueType(id: IssueId, issueType: string): Promise<IssueTypeDefinition | null> {
    const issue = await this.resolveIssueRef(id);
    const resolved = await this.resolveIssueType(issueType);
    return this.issueTypes.setIssueType(issue.nodeId, resolved.id);
  }

  /**
   * Resolves an issue type reference (node id or name) against the repository owner's catalogue.
   * An unknown one throws `UnknownIssueTypeError` (carrying the available types), so a caller
   * that is about to create an issue can refuse it before anything is written.
   */
  async resolveIssueType(issueType: string): Promise<{ id: string; name: string }> {
    const reference = issueType.trim();
    const catalogue = await this.listIssueTypes();

    const byId = catalogue.find((type) => type.id === reference);
    if (byId?.id) return { id: byId.id, name: byId.name };

    const byName = catalogue.find((type) => type.name.toLowerCase() === reference.toLowerCase());
    if (byName?.id) return { id: byName.id, name: byName.name };

    if (reference.startsWith("IT_")) {
      return { id: reference, name: reference };
    }

    throw new UnknownIssueTypeError(
      issueType,
      catalogue.map((type) => type.name)
    );
  }

  // =========================================================================
  // Reverse membership — which projects is this issue in?
  // =========================================================================

  /**
   * The projects an issue is a member of.
   *
   * Read from GitHub's `Issue.projectItems(includeArchived: true)`, so a
   * caller can tell whether an issue is already tracked on another board.
   */
  async getProjectMembership(id: IssueId): Promise<IssueProjectMembership> {
    const issue = await this.resolveIssueRef(id);

    let found = false;
    const items = await collectConnection(
      async (after) => {
        const response = await this.graphql<GetProjectMembershipResponse>(
          GET_PROJECT_MEMBERSHIP_QUERY,
          { issueId: issue.nodeId, after }
        );
        if (!response.node) return null;
        found = true;
        return response.node.projectItems;
      },
      this.logger,
      `Project items of issue ${id}`
    );

    if (!found) {
      throw new Error(`Issue not found: ${id}`);
    }

    return {
      issueId: issue.nodeId,
      projectIds: items.map((item) => item.project.id),
      itemIds: items.map((item) => item.id),
      projects: items.map((item) => ({
        id: item.project.id,
        number: item.project.number,
        title: item.project.title,
      })),
    };
  }

  /**
   * Whether an issue is a member of the given project.
   *
   * Answers the "the issue is not in the requested project" question from
   * live data instead of from a client-side guess.
   */
  async isInProject(id: IssueId, projectId: string): Promise<boolean> {
    const membership = await this.getProjectMembership(id);
    return membership.projectIds.includes(projectId);
  }

  // =========================================================================
  // Private helpers
  // =========================================================================

  /** Resolve an issue reference to its node id and number. */
  private async resolveIssueRef(id: IssueId): Promise<IssueRef> {
    const parsed = parseInt(id, 10);
    const issue =
      !Number.isNaN(parsed) && String(parsed) === id ? await this.findByNumber(parsed) : null;

    if (issue) return { nodeId: issue.id, number: issue.number };

    await this.assertNodesInAllowedRepos([id]);
    const byNodeId = await this.findByNodeId(id);
    if (!byNodeId) throw new Error(`Issue not found: ${id}`);

    return { nodeId: byNodeId.id, number: byNodeId.number };
  }
}
