import type { components } from "@octokit/openapi-types";
import type { RestEndpointMethodTypes } from "@octokit/rest";
import type {
  CreateMilestone,
  Issue,
  Milestone,
  MilestoneId,
  MilestoneRepository,
} from "../../../domain/types";
import { parseResourceStatus, toStatusString } from "../../../domain/utils/StatusParser";
import type { GitHubConfig } from "../GitHubConfig";
import type { OctokitInstance } from "../types";
import { collectConnection, MAX_CONNECTION_PAGES } from "../util/paginate";
import { BaseGitHubRepository } from "./BaseRepository";
import { GitHubIssueRepository } from "./GitHubIssueRepository";

type RestMilestonePayload = components["schemas"]["milestone"];
type CreateMilestoneParams = RestEndpointMethodTypes["issues"]["createMilestone"]["parameters"];
type UpdateMilestoneParams = RestEndpointMethodTypes["issues"]["updateMilestone"]["parameters"];
type DeleteMilestoneParams = RestEndpointMethodTypes["issues"]["deleteMilestone"]["parameters"];
type ListMilestonesParams = RestEndpointMethodTypes["issues"]["listMilestones"]["parameters"];

interface GitHubMilestone {
  id: string;
  number: number;
  title: string;
  description: string | null;
  dueOn: string | null;
  state: "open" | "closed";
  createdAt: string;
  updatedAt: string;
  closedAt?: string | null;
  progressPercentage: number;
  open: { totalCount: number };
  closed: { totalCount: number };
}

/** The milestone selection every GraphQL read shares, progress counts included. */
const MILESTONE_FIELDS = `
  id
  number
  title
  description
  dueOn
  state
  createdAt
  updatedAt
  progressPercentage
  open: issues(states: OPEN) { totalCount }
  closed: issues(states: CLOSED) { totalCount }
`;

interface GetMilestoneResponse {
  repository: {
    milestone: GitHubMilestone | null;
  };
}

interface ListMilestonesResponse {
  repository: {
    milestones: {
      nodes: GitHubMilestone[];
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  } | null;
}

interface ListMilestonesPageResponse {
  repository: {
    milestones: {
      totalCount: number;
      nodes: GitHubMilestone[];
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  } | null;
}

/**
 * GitHub's REST `due_on` takes a full `YYYY-MM-DDTHH:MM:SSZ` timestamp and refuses a
 * bare date ("2026-03-31 is not a valid date-time"). A due date is accepted as any
 * string `Date.parse` reads (the tool schema checks that); a date-only or zone-less
 * value is read as UTC, so the same input names the same instant on every machine.
 */
export function toGitHubDueOn(dueDate: string): string {
  const text = dueDate.trim();
  const utcText = /^\d{4}-\d{2}-\d{2}$/.test(text)
    ? `${text}T00:00:00Z`
    : /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)
      ? `${text.replace(" ", "T")}Z`
      : text;
  const instant = new Date(utcText);
  if (Number.isNaN(instant.getTime())) throw new Error(`Invalid milestone due date: ${dueDate}`);
  return instant.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export class GitHubMilestoneRepository extends BaseGitHubRepository implements MilestoneRepository {
  private readonly factory: { createIssueRepository: () => GitHubIssueRepository };

  constructor(octokit: OctokitInstance, config: GitHubConfig) {
    super(octokit, config);
    // We need to add a factory field to the class in order to create other repositories
    this.factory = {
      createIssueRepository: () => {
        return new GitHubIssueRepository(octokit, config);
      },
    };
  }

  private mapGitHubMilestoneToMilestone(githubMilestone: GitHubMilestone): Milestone {
    return {
      id: githubMilestone.id,
      number: parseInt(githubMilestone.number.toString(), 10),
      title: githubMilestone.title,
      description: githubMilestone.description || "",
      dueDate: githubMilestone.dueOn || undefined,
      status: parseResourceStatus(githubMilestone.state, "githubMilestone"),
      progress: {
        percent: githubMilestone.progressPercentage,
        complete: githubMilestone.closed.totalCount,
        total: githubMilestone.open.totalCount + githubMilestone.closed.totalCount,
      },
      createdAt: githubMilestone.createdAt,
      updatedAt: githubMilestone.updatedAt,
      url: `https://github.com/${this.owner}/${this.repo}/milestone/${githubMilestone.number}`,
    };
  }

  private mapRestMilestoneToMilestone(restMilestone: RestMilestonePayload): Milestone {
    const closed = restMilestone.closed_issues || 0;
    const total = closed + (restMilestone.open_issues || 0);
    return {
      id: restMilestone.node_id,
      number: restMilestone.number,
      title: restMilestone.title,
      description: restMilestone.description || "",
      dueDate: restMilestone.due_on || undefined,
      status: parseResourceStatus(restMilestone.state, "githubMilestone"),
      progress: {
        percent: total === 0 ? 0 : (closed / total) * 100,
        complete: closed,
        total,
      },
      createdAt: restMilestone.created_at,
      updatedAt: restMilestone.updated_at,
      url: `https://github.com/${this.owner}/${this.repo}/milestone/${restMilestone.number}`,
    };
  }

  async create(data: CreateMilestone): Promise<Milestone> {
    // Use REST API for milestone creation since GraphQL doesn't support it
    const response = await this.rest(
      (params: CreateMilestoneParams) => this.octokit.rest.issues.createMilestone(params),
      {
        title: data.title,
        description: data.description,
        due_on: data.dueDate === undefined ? undefined : toGitHubDueOn(data.dueDate),
        state: "open",
      }
    );

    return this.mapRestMilestoneToMilestone(response);
  }

  async update(id: MilestoneId, data: Partial<Milestone>): Promise<Milestone> {
    // REST API needs milestone_number (integer). Callers may pass either a
    // numeric string ("22") or a GraphQL node ID ("MI_kwDO...").
    const milestoneNumber = await this.resolveNumber(id);

    const response = await this.rest(
      (params: UpdateMilestoneParams) => this.octokit.rest.issues.updateMilestone(params),
      {
        milestone_number: milestoneNumber,
        title: data.title,
        description: data.description,
        due_on: data.dueDate === undefined ? undefined : toGitHubDueOn(data.dueDate),
        // Only touch the state when the caller asked for one: editing a closed
        // milestone's title must not re-open it.
        state:
          data.status === undefined ? undefined : toStatusString(data.status, "githubMilestone"),
      }
    );

    return this.mapRestMilestoneToMilestone(response);
  }

  async delete(id: MilestoneId): Promise<void> {
    const milestoneNumber = await this.resolveNumber(id);

    await this.rest(
      (params: DeleteMilestoneParams) => this.octokit.rest.issues.deleteMilestone(params),
      { milestone_number: milestoneNumber }
    );
  }

  /** Resolve any milestone ID format to its numeric milestone_number. */
  private async resolveNumber(id: MilestoneId): Promise<number> {
    const parsed = parseInt(id, 10);
    if (!Number.isNaN(parsed) && String(parsed) === id) return parsed;
    // Node ID — the number only means something in this repository, so the node must live here
    await this.assertNodesInAllowedRepos([id]);
    const milestone = await this.findByNodeId(id);
    if (!milestone) throw new Error(`Milestone not found: ${id}`);
    return milestone.number;
  }

  async findById(id: MilestoneId): Promise<Milestone | null> {
    const milestoneNumber = parseInt(id, 10);

    // If id is a numeric string (e.g. "22"), query by milestone number.
    // If id is a node ID (e.g. "MI_kwDO..."), query by node ID.
    if (!Number.isNaN(milestoneNumber) && String(milestoneNumber) === id) {
      return this.findByNumber(milestoneNumber);
    }
    return this.findByNodeId(id);
  }

  private async findByNumber(number: number): Promise<Milestone | null> {
    const query = `
      query($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
          milestone(number: $number) {
            ${MILESTONE_FIELDS}
          }
        }
      }
    `;

    const response = await this.graphql<GetMilestoneResponse>(query, {
      owner: this.owner,
      repo: this.repo,
      number,
    });

    const milestone = response.repository.milestone;
    if (!milestone) return null;

    return this.mapGitHubMilestoneToMilestone(milestone);
  }

  private async findByNodeId(nodeId: string): Promise<Milestone | null> {
    const query = `
      query($id: ID!) {
        node(id: $id) {
          ... on Milestone {
            ${MILESTONE_FIELDS}
          }
        }
      }
    `;

    type NodeResponse = { node: GitHubMilestone | null };
    const response = await this.graphql<NodeResponse>(query, { id: nodeId });
    if (!response.node) return null;

    return this.mapGitHubMilestoneToMilestone(response.node);
  }

  async findAll(): Promise<Milestone[]> {
    const query = `
      query($owner: String!, $repo: String!, $after: String) {
        repository(owner: $owner, name: $repo) {
          milestones(first: 100, after: $after, orderBy: { field: CREATED_AT, direction: DESC }) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              ${MILESTONE_FIELDS}
            }
          }
        }
      }
    `;

    const milestones = await collectConnection<GitHubMilestone>(
      async (after) => {
        const response = await this.graphql<ListMilestonesResponse>(query, {
          owner: this.owner,
          repo: this.repo,
          after,
        });
        return response.repository?.milestones;
      },
      this.logger,
      `Milestones of ${this.owner}/${this.repo}`
    );

    return milestones.map((milestone) => this.mapGitHubMilestoneToMilestone(milestone));
  }

  /**
   * ONE page of milestones as a GraphQL connection page, filtered and ordered on
   * GitHub: the building block of the cursor-paged `list` action. `after` is the
   * `endCursor` of the previous page.
   */
  async findPage(options: {
    state?: "open" | "closed" | "all";
    sort?: "due_date" | "created_at" | "updated_at";
    direction?: "asc" | "desc";
    limit: number;
    after?: string;
  }): Promise<{
    nodes: Milestone[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    totalCount: number;
  }> {
    const query = `
      query($owner: String!, $repo: String!, $first: Int!, $after: String, $states: [MilestoneState!], $orderBy: MilestoneOrder) {
        repository(owner: $owner, name: $repo) {
          milestones(first: $first, after: $after, states: $states, orderBy: $orderBy) {
            totalCount
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              ${MILESTONE_FIELDS}
            }
          }
        }
      }
    `;

    const state = options.state ?? "open";
    const sortField = {
      due_date: "DUE_DATE",
      created_at: "CREATED_AT",
      updated_at: "UPDATED_AT",
    }[options.sort ?? "due_date"];
    const response = await this.graphql<ListMilestonesPageResponse>(query, {
      owner: this.owner,
      repo: this.repo,
      first: Math.min(Math.max(1, options.limit), 100),
      after: options.after ?? null,
      states: state === "all" ? null : [state.toUpperCase()],
      orderBy: { field: sortField, direction: options.direction === "desc" ? "DESC" : "ASC" },
    });

    const connection = response.repository?.milestones;
    if (!connection) {
      return { nodes: [], pageInfo: { hasNextPage: false, endCursor: null }, totalCount: 0 };
    }
    return {
      nodes: connection.nodes.map((milestone) => this.mapGitHubMilestoneToMilestone(milestone)),
      pageInfo: connection.pageInfo,
      totalCount: connection.totalCount,
    };
  }

  /** Milestones (any state) due on or before `before`. */
  async findByDueDate(before: Date): Promise<Milestone[]> {
    return this.listDueBefore(before, "all");
  }

  /** Open milestones whose due date has passed; a closed milestone is not overdue. */
  async getOverdue(): Promise<Milestone[]> {
    return this.listDueBefore(new Date(), "open");
  }

  /**
   * Page through REST milestones ordered by due date (ascending) and stop at
   * the first one due after `before`. REST cannot filter by due date, so the
   * ordering is what bounds the scan; milestones without a due date are
   * skipped wherever the API sorts them.
   */
  private async listDueBefore(before: Date, state: "open" | "all"): Promise<Milestone[]> {
    const result: Milestone[] = [];
    const perPage = 100;

    for (let page = 1; page <= MAX_CONNECTION_PAGES; page++) {
      const milestones = await this.rest(
        (params: ListMilestonesParams) => this.octokit.rest.issues.listMilestones(params),
        { state, sort: "due_on", direction: "asc", per_page: perPage, page },
        { idempotent: true }
      );

      for (const milestone of milestones) {
        if (!milestone.due_on) continue;
        if (new Date(milestone.due_on) > before) return result;
        result.push(this.mapRestMilestoneToMilestone(milestone));
      }

      if (milestones.length < perPage) return result;
    }

    this.logger.warn(
      `Milestone due-date scan truncated after ${MAX_CONNECTION_PAGES} pages; more milestones exist`
    );
    return result;
  }

  async getIssues(id: MilestoneId): Promise<Issue[]> {
    // We can leverage the IssueRepository's findByMilestone method
    const issueRepo = this.factory.createIssueRepository();
    return issueRepo.findByMilestone(id);
  }
}
