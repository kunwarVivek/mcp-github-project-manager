import {
  connectionAfterFromCursor,
  type ListResult,
  listFromConnection,
  makeListResult,
} from "../domain/contract";
import { ResourceNotFoundError } from "../domain/errors";
import { ResourceStatus, ResourceType } from "../domain/resource-types";
import { countOf, plural } from "../domain/text";
import type { CreateMilestone, Issue, Milestone } from "../domain/types";
import { filterByStatus, parseResourceStatus } from "../domain/utils/StatusParser";
import { MilestoneMetrics as MilestoneMetricsVO } from "../domain/value-objects/MilestoneMetrics";
import type { GitHubRepositoryFactory } from "../infrastructure/github/GitHubRepositoryFactory";
import type { GitHubIssueRepository } from "../infrastructure/github/repositories/GitHubIssueRepository";
import type { GitHubMilestoneRepository } from "../infrastructure/github/repositories/GitHubMilestoneRepository";
import { safeCall } from "./utils/safeCall";

/**
 * Metrics for a milestone including completion status and issue counts.
 * @deprecated Use MilestoneMetrics from value-objects instead
 */
export interface MilestoneMetrics {
  id: string;
  title: string;
  dueDate?: string | null;
  openIssues: number;
  closedIssues: number;
  totalIssues: number;
  completionPercentage: number;
  status: ResourceStatus;
  issues?: Issue[];
  isOverdue: boolean;
  /** Due within 7 days and under 50% complete. */
  isAtRisk: boolean;
  /** Days until the due date; negative once it has passed. */
  daysRemaining?: number;
  /** Days past the due date (positive); absent when not overdue. */
  daysOverdue?: number;
}

/** Overdue milestones with no issues, summarised once so a listing does not repeat them. */
/** The open work a milestone would be closed over; `openIssues` is bounded, `openCount` is not. */
export interface MilestoneClosePreview {
  title: string;
  alreadyClosed: boolean;
  openCount: number;
  openIssues: Array<{ number: number; title: string; url: string }>;
  truncated: boolean;
}

export interface EmptyPastDue {
  count: number;
  /** Milestone numbers, oldest due first, capped. */
  numbers: number[];
  note: string;
}

const EMPTY_LIST_CAP = 10;

function byDueDate(a: Milestone, b: Milestone): number {
  if (!a.dueDate || !b.dueDate) return 0;
  return new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime();
}

/**
 * MilestoneService handles milestone CRUD operations and metrics calculations.
 *
 * This service is extracted from ProjectManagementService to provide a focused,
 * testable interface for milestone-related operations.
 *
 * Can be instantiated directly with a GitHubRepositoryFactory or via dependency injection.
 */
export class MilestoneService {
  private readonly factory: GitHubRepositoryFactory;

  constructor(factory: GitHubRepositoryFactory) {
    this.factory = factory;
  }

  private get milestoneRepo(): GitHubMilestoneRepository {
    return this.factory.createMilestoneRepository();
  }

  private get issueRepo(): GitHubIssueRepository {
    return this.factory.createIssueRepository();
  }

  /**
   * Gets metrics for a specific milestone including issue counts and completion percentage.
   *
   * @param id - The milestone ID
   * @param includeIssues - Whether to include the full issue list in the response
   * @returns Milestone metrics including completion percentage and overdue status
   * @throws ResourceNotFoundError if the milestone doesn't exist
   */
  async getMilestoneMetrics(id: string, includeIssues: boolean = false): Promise<MilestoneMetrics> {
    return safeCall(async () => {
      const milestone = await this.milestoneRepo.findById(id);
      if (!milestone) {
        throw new ResourceNotFoundError(ResourceType.MILESTONE, id);
      }

      // GitHub filters by milestone and every page is followed, so the counts
      // are right however many issues the repository has.
      const issues = await this.issueRepo.findByMilestone(milestone.id);
      return this.buildMetrics(milestone, issues, includeIssues);
    });
  }

  private buildMetrics(
    milestone: Milestone,
    issues: Issue[],
    includeIssues: boolean
  ): MilestoneMetrics {
    const closedIssues = issues.filter(
      (issue) => issue.status === ResourceStatus.CLOSED || issue.status === ResourceStatus.COMPLETED
    ).length;
    return this.metricsFromCounts(
      milestone,
      issues.length,
      closedIssues,
      includeIssues ? issues : undefined
    );
  }

  private metricsFromCounts(
    milestone: Milestone,
    totalIssues: number,
    closedIssues: number,
    issues?: Issue[]
  ): MilestoneMetrics {
    // Create immutable value object
    const metrics = MilestoneMetricsVO.create({
      milestoneId: milestone.id,
      title: milestone.title,
      dueDate: milestone.dueDate,
      totalIssues,
      closedIssues,
      status: milestone.status,
      issues,
    });

    const daysUntilDue = metrics.daysUntilDue;
    return {
      id: metrics.milestoneId,
      title: metrics.title,
      dueDate: metrics.dueDate ?? undefined,
      openIssues: metrics.openIssues,
      closedIssues: metrics.closedIssues,
      totalIssues: metrics.totalIssues,
      completionPercentage: metrics.completionPercentage,
      status: metrics.status,
      issues,
      isOverdue: metrics.isOverdue,
      isAtRisk: metrics.isAtRisk,
      // Signed: negative once the due date has passed.
      daysRemaining: daysUntilDue,
      daysOverdue: metrics.isOverdue ? Math.max(1, -(daysUntilDue ?? 0)) : undefined,
    };
  }

  /**
   * Metrics for a few milestones without listing the repository's issues: the counts GitHub
   * keeps on each milestone answer the summary view; only the detail view (or a milestone
   * that carries no counts) loads that milestone's own issues.
   */
  private async buildMetricsFromProgress(
    milestones: Milestone[],
    includeIssues: boolean
  ): Promise<MilestoneMetrics[]> {
    return Promise.all(
      milestones.map(async (milestone) => {
        if (!includeIssues && milestone.progress !== undefined) {
          return this.metricsFromCounts(
            milestone,
            milestone.progress.total,
            milestone.progress.complete
          );
        }
        return this.buildMetrics(
          milestone,
          await this.issueRepo.findByMilestone(milestone.id),
          includeIssues
        );
      })
    );
  }

  /** Metrics for several milestones from ONE issue load, grouped by milestone. */
  private async buildMetricsForMany(
    milestones: Milestone[],
    includeIssues: boolean
  ): Promise<MilestoneMetrics[]> {
    if (milestones.length === 0) return [];

    const byMilestone = new Map<string, Issue[]>();
    for (const issue of await this.issueRepo.findAll()) {
      if (!issue.milestoneId) continue;
      const group = byMilestone.get(issue.milestoneId);
      if (group) group.push(issue);
      else byMilestone.set(issue.milestoneId, [issue]);
    }

    return milestones.map((milestone) =>
      this.buildMetrics(milestone, byMilestone.get(milestone.id) ?? [], includeIssues)
    );
  }

  /** Open milestones past their due date, oldest due date first. */
  private async overdueSorted(): Promise<Milestone[]> {
    // The repository returns open milestones whose due date has passed.
    const overdue = (await this.milestoneRepo.getOverdue()).filter(
      (milestone) =>
        milestone.status !== ResourceStatus.COMPLETED && milestone.status !== ResourceStatus.CLOSED
    );
    return overdue.sort(byDueDate);
  }

  /** Open milestones due within `daysAhead` days from now, soonest first. */
  private async upcomingSorted(daysAhead: number): Promise<Milestone[]> {
    const now = new Date();
    const futureDate = new Date(now);
    futureDate.setDate(now.getDate() + daysAhead);

    const upcoming = (await this.milestoneRepo.findByDueDate(futureDate)).filter(
      (milestone) =>
        milestone.dueDate !== undefined &&
        new Date(milestone.dueDate) > now &&
        milestone.status !== ResourceStatus.COMPLETED &&
        milestone.status !== ResourceStatus.CLOSED
    );
    return upcoming.sort(byDueDate);
  }

  /**
   * Gets all overdue milestones (past due date and not completed/closed).
   *
   * @param limit - Maximum number of milestones to return
   * @param includeIssues - Whether to include the full issue list for each milestone
   * @returns Array of overdue milestone metrics, sorted by due date (oldest first)
   */
  async getOverdueMilestones(
    limit: number = 10,
    includeIssues: boolean = false
  ): Promise<MilestoneMetrics[]> {
    return safeCall(async () =>
      this.buildMetricsForMany((await this.overdueSorted()).slice(0, limit), includeIssues)
    );
  }

  /**
   * Overdue milestones as a `ListResult`, oldest due date first. `total` is the
   * number of listed overdue milestones: when it exceeds `limit` the result is
   * `truncated` (the rest is not reachable by cursor; raise `limit`).
   * Milestones holding no issues are housekeeping, not schedule slip: they are
   * left out (counted in `emptyPastDue`) unless `includeEmpty` is set.
   */
  async getOverdueMilestonesPage(options: {
    limit: number;
    includeIssues?: boolean;
    includeEmpty?: boolean;
  }): Promise<ListResult<MilestoneMetrics> & { emptyPastDue?: EmptyPastDue }> {
    return safeCall(async () => {
      const all = await this.overdueSorted();
      const empty = all.filter((m) => m.progress?.total === 0);
      const listed = options.includeEmpty ? all : all.filter((m) => m.progress?.total !== 0);
      const items = await this.buildMetricsFromProgress(
        listed.slice(0, options.limit),
        options.includeIssues ?? false
      );
      const page = makeListResult(items, { total: listed.length });
      if (options.includeEmpty || empty.length === 0) return page;
      return {
        ...page,
        emptyPastDue: {
          count: empty.length,
          numbers: empty.slice(0, EMPTY_LIST_CAP).map((m) => m.number),
          note: `${countOf(empty.length, "empty past-due milestone")} (no issues) ${plural(empty.length, "was", "were")} left out; close ${plural(empty.length, "it", "them")}, or pass includeEmpty:true to list ${plural(empty.length, "it", "them")}.`,
        },
      };
    });
  }

  /**
   * Gets milestones that are due within the specified number of days.
   *
   * @param daysAhead - Number of days to look ahead
   * @param limit - Maximum number of milestones to return
   * @param includeIssues - Whether to include the full issue list for each milestone
   * @returns Array of upcoming milestone metrics, sorted by due date (soonest first)
   */
  async getUpcomingMilestones(
    daysAhead: number = 30,
    limit: number = 10,
    includeIssues: boolean = false
  ): Promise<MilestoneMetrics[]> {
    return safeCall(async () =>
      this.buildMetricsForMany(
        (await this.upcomingSorted(daysAhead)).slice(0, limit),
        includeIssues
      )
    );
  }

  /** Upcoming milestones as a `ListResult`; truncation works as in {@link getOverdueMilestonesPage}. */
  async getUpcomingMilestonesPage(options: {
    daysAhead: number;
    limit: number;
    includeIssues?: boolean;
  }): Promise<ListResult<MilestoneMetrics>> {
    return safeCall(async () => {
      const all = await this.upcomingSorted(options.daysAhead);
      const items = await this.buildMetricsForMany(
        all.slice(0, options.limit),
        options.includeIssues ?? false
      );
      return makeListResult(items, { total: all.length });
    });
  }

  /**
   * Creates a new milestone.
   *
   * @param data - Milestone creation data
   * @returns The created milestone
   */
  async createMilestone(data: {
    title: string;
    description: string;
    dueDate?: string;
  }): Promise<Milestone> {
    return safeCall(async () => {
      const milestoneData: CreateMilestone = {
        title: data.title,
        description: data.description,
        dueDate: data.dueDate,
      };

      const milestone = await this.milestoneRepo.create(milestoneData);
      // Return plain object for MCP compatibility
      return milestone;
    });
  }

  /**
   * Lists milestones with optional filtering and sorting.
   *
   * @param status - Filter by status: 'open', 'closed', or 'all'
   * @param sort - Sort field: 'due_date', 'title', or 'created_at'
   * @param direction - Sort direction: 'asc' or 'desc'
   * @returns Array of milestones matching the criteria
   */
  async listMilestones(
    status: string = "open",
    sort: string = "created_at",
    direction: string = "asc"
  ): Promise<Milestone[]> {
    return safeCall(async () => {
      // Get all milestones
      const milestones = await this.milestoneRepo.findAll();

      // Filter by status if needed
      let filteredMilestones = milestones;
      if (status !== "all") {
        filteredMilestones = filterByStatus(milestones, status, "milestone");
      }

      // Sort the milestones
      filteredMilestones.sort((a, b) => {
        let valueA: string, valueB: string;

        switch (sort) {
          case "due_date":
            valueA = a.dueDate || "";
            valueB = b.dueDate || "";
            break;
          case "title":
            valueA = a.title;
            valueB = b.title;
            break;
          default:
            valueA = a.createdAt;
            valueB = b.createdAt;
        }

        const comparison = valueA.localeCompare(valueB);
        return direction === "asc" ? comparison : -comparison;
      });

      // Return plain objects for MCP compatibility
      return filteredMilestones;
    });
  }

  /**
   * Updates an existing milestone.
   *
   * @param data - Milestone update data including the milestone ID
   * @returns The updated milestone
   * @throws ResourceNotFoundError if the milestone doesn't exist
   */
  async updateMilestone(data: {
    milestoneId: string;
    title?: string;
    description?: string;
    dueDate?: string | null;
    state?: "open" | "closed";
  }): Promise<Milestone> {
    return safeCall(async () => {
      // Convert state to ResourceStatus if provided
      let status: ResourceStatus | undefined;
      if (data.state) {
        status = parseResourceStatus(data.state, "milestone");
      }

      // Map input data to domain model
      const milestoneData: Partial<Milestone> = {
        title: data.title,
        description: data.description,
        dueDate: data.dueDate === null ? undefined : data.dueDate,
        status,
      };

      // Clean up undefined values
      Object.keys(milestoneData).forEach((key) => {
        if (milestoneData[key as keyof Partial<Milestone>] === undefined) {
          delete milestoneData[key as keyof Partial<Milestone>];
        }
      });

      const milestone = await this.milestoneRepo.update(data.milestoneId, milestoneData);
      // Return plain object for MCP compatibility
      return milestone;
    });
  }

  /**
   * What closing a milestone would leave behind: how many of its issues are still open and
   * the first `cap` of them. An already closed milestone has nothing to preview.
   *
   * @throws ResourceNotFoundError if the milestone doesn't exist
   */
  async previewClose(milestoneId: string, cap = 20): Promise<MilestoneClosePreview> {
    return safeCall(async () => {
      const milestone = await this.milestoneRepo.findById(milestoneId);
      if (!milestone) throw new ResourceNotFoundError(ResourceType.MILESTONE, milestoneId);
      const alreadyClosed =
        milestone.status === ResourceStatus.CLOSED || milestone.status === ResourceStatus.COMPLETED;
      const open = alreadyClosed
        ? []
        : (await this.issueRepo.findByMilestone(milestone.id)).filter(
            (i) => i.status !== ResourceStatus.CLOSED && i.status !== ResourceStatus.COMPLETED
          );
      return {
        title: milestone.title,
        alreadyClosed,
        openCount: open.length,
        openIssues: open.slice(0, cap).map(({ number, title, url }) => ({ number, title, url })),
        truncated: open.length > cap,
      };
    });
  }

  /**
   * One page of milestones, filtered and ordered by GitHub. `cursor` is the
   * `pageInfo.nextCursor` of the previous page (a foreign or malformed one is a
   * `ValidationError`); `total` is the number of milestones matching `status`,
   * reported on the first page.
   */
  async listMilestonesPage(options: {
    status?: "open" | "closed" | "all";
    sort?: "due_date" | "created_at" | "updated_at";
    direction?: "asc" | "desc";
    limit: number;
    cursor?: string;
  }): Promise<ListResult<Milestone>> {
    return safeCall(async () => {
      const page = await this.milestoneRepo.findPage({
        state: options.status,
        sort: options.sort,
        direction: options.direction,
        limit: options.limit,
        after: connectionAfterFromCursor(options.cursor),
      });
      return listFromConnection(page, (milestone) => milestone, { cursor: options.cursor });
    });
  }

  /**
   * Deletes a milestone (GitHub unassigns its issues; they are not deleted).
   *
   * With `dryRun` nothing is deleted: the answer says which milestone would go
   * and how many issues would lose it.
   *
   * @throws ResourceNotFoundError if the milestone doesn't exist (dry run) or GitHub reports 404
   */
  async deleteMilestone(data: { milestoneId: string; dryRun?: boolean }): Promise<{
    success: boolean;
    message: string;
    dryRun: boolean;
    unassignedIssues?: number;
  }> {
    return safeCall(async () => {
      if (data.dryRun) {
        const milestone = await this.milestoneRepo.findById(data.milestoneId);
        if (!milestone) throw new ResourceNotFoundError(ResourceType.MILESTONE, data.milestoneId);
        const issues = await this.issueRepo.findByMilestone(milestone.id);
        return {
          success: true,
          dryRun: true,
          unassignedIssues: issues.length,
          message: `Would delete milestone "${milestone.title}"; ${countOf(issues.length, "issue")} would lose it.`,
        };
      }
      await this.milestoneRepo.delete(data.milestoneId);

      return {
        success: true,
        dryRun: false,
        message: `Milestone ${data.milestoneId} has been deleted`,
      };
    });
  }
}
