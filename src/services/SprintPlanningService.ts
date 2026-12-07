import { inject, injectable } from "tsyringe";
import { z } from "zod";
import {
  type ListResult,
  type ListView,
  listFromRestPage,
  restPageFromCursor,
} from "../domain/contract";
import { ResourceNotFoundError } from "../domain/errors";
import { ResourceStatus, ResourceType } from "../domain/resource-types";
import type { CreateSprint, Issue, Sprint, SprintIssueFailure, SprintItem } from "../domain/types";
import { parseResourceStatus } from "../domain/utils/StatusParser";
import { SprintMetrics as SprintMetricsVO } from "../domain/value-objects/SprintMetrics";
import type { GitHubRepositoryFactory } from "../infrastructure/github/GitHubRepositoryFactory";
import type { GitHubIssueRepository } from "../infrastructure/github/repositories/GitHubIssueRepository";
import type { GitHubSprintRepository } from "../infrastructure/github/repositories/GitHubSprintRepository";
import { safeCall } from "./utils/safeCall";

/**
 * Schema for validating sprint planning input
 */
const PlanSprintSchema = z.object({
  sprint: z.object({
    title: z.string().min(1, "Sprint title is required"),
    description: z.string(),
    startDate: z.string().refine((val) => !Number.isNaN(Date.parse(val)), {
      message: "Start date must be a valid date string",
    }),
    endDate: z.string().refine((val) => !Number.isNaN(Date.parse(val)), {
      message: "End date must be a valid date string",
    }),
    status: z.nativeEnum(ResourceStatus).optional(),
    issues: z.array(z.string()).optional(),
  }),
  issueIds: z.array(z.number()),
  projectId: z.string().optional(),
});

/** What deleting a sprint removes (and, unless `dryRun`, did remove). */
export interface SprintDeletion {
  /** True when the iteration was removed from the project; always false for a dry run. */
  deleted: boolean;
  dryRun: boolean;
  sprintId: string;
  title: string;
  /** Items that hold this iteration and lose that field value. */
  assignedItems: number;
  /** Of those, items whose issue is still open: unfinished work falling back to the backlog. */
  openItems: number;
  message: string;
}

/** A planned sprint plus the issues that could not be assigned to it. */
export type PlannedSprint = Sprint & { failedIssues: SprintIssueFailure[] };

/**
 * Metrics for a sprint including completion status and timeline
 * @deprecated Use SprintMetrics from value-objects instead
 */
export interface SprintMetrics {
  id: string;
  title: string;
  startDate: string;
  endDate: string;
  totalIssues: number;
  completedIssues: number;
  remainingIssues: number;
  completionPercentage: number;
  status: ResourceStatus;
  issues?: Issue[];
  daysRemaining?: number;
  isActive: boolean;
}

/**
 * Service for sprint planning, lifecycle management, and metrics.
 *
 * Handles:
 * - Sprint CRUD operations (create, read, update)
 * - Issue-sprint associations (add/remove issues)
 * - Sprint metrics and status calculations
 * - Finding current/active sprints
 *
 * NOTE: `createSprint` and `planSprint` were consolidated into a unified implementation.
 * `createSprint` is the simpler factory method, while `planSprint` provides Zod validation
 * and automatic issue association. Both are retained for different use cases.
 */
@injectable()
export class SprintPlanningService {
  constructor(@inject("GitHubRepositoryFactory") private factory: GitHubRepositoryFactory) {}

  private get sprintRepo(): GitHubSprintRepository {
    return this.factory.createSprintRepository();
  }

  private get issueRepo(): GitHubIssueRepository {
    return this.factory.createIssueRepository();
  }

  /**
   * Plan and create a sprint with associated issues.
   *
   * This method validates input with Zod schema, creates the sprint,
   * and associates the specified issues with the sprint.
   *
   * @param data - Sprint configuration and issue IDs to associate
   * @returns The created sprint
   * @throws ValidationError if input validation fails
   */
  async planSprint(data: {
    sprint: CreateSprint;
    issueIds: number[];
    projectId?: string;
  }): Promise<PlannedSprint> {
    return safeCall(async () => {
      // Validate input with Zod schema
      const validatedData = PlanSprintSchema.parse(data);
      const projectId = validatedData.projectId ?? data.sprint.projectId;
      const stringIssueIds = validatedData.issueIds.map((id) => id.toString());

      const created = await this.sprintRepo.create({
        ...validatedData.sprint,
        issues: [],
        projectId,
        status: validatedData.sprint.status || ResourceStatus.PLANNED,
      });

      // Sprint membership is the issue's value on the project's iteration
      // field (never a milestone); failures are reported per issue.
      if (stringIssueIds.length === 0) {
        return { ...created, failedIssues: [] };
      }
      const outcome = await this.sprintRepo.addIssues(created.id, stringIssueIds, projectId);
      return { ...created, issues: outcome.succeeded, failedIssues: outcome.failed };
    });
  }

  /**
   * Find sprints by filter criteria.
   *
   * @param filters - Optional filters (e.g., by status)
   * @returns Array of matching sprints
   */
  async findSprints(filters?: { status?: ResourceStatus }, projectId?: string): Promise<Sprint[]> {
    return safeCall(async () => {
      const sprints = await this.sprintRepo.findAll(filters, projectId);
      // Return plain objects for MCP compatibility
      return sprints;
    });
  }

  /**
   * Update an existing sprint's properties.
   *
   * @param data - Sprint ID and fields to update
   * @returns The updated sprint
   */
  async updateSprint(data: {
    sprintId: string;
    title?: string;
    description?: string;
    startDate?: string;
    endDate?: string;
    status?: "planned" | "active" | "completed";
    issues?: string[];
    projectId?: string;
  }): Promise<Sprint> {
    return safeCall(async () => {
      // Convert status string to ResourceStatus enum if provided
      let resourceStatus: ResourceStatus | undefined;
      if (data.status) {
        resourceStatus = parseResourceStatus(data.status, "sprint");
      }

      // Map input data to domain model
      const sprintData: Partial<Sprint> = {
        title: data.title,
        description: data.description,
        startDate: data.startDate,
        endDate: data.endDate,
        status: resourceStatus,
        issues: data.issues,
      };

      // Clean up undefined values
      Object.keys(sprintData).forEach((key) => {
        if (sprintData[key as keyof Partial<Sprint>] === undefined) {
          delete sprintData[key as keyof Partial<Sprint>];
        }
      });

      const updatedData = await this.sprintRepo.update(data.sprintId, sprintData, data.projectId);
      // Return plain object for MCP compatibility
      return updatedData;
    });
  }

  /**
   * Add issues to an existing sprint.
   *
   * @param data - Sprint ID and issue IDs to add
   * @returns Result with count of added issues
   */
  async addIssuesToSprint(data: {
    sprintId: string;
    issueIds: string[];
    projectId?: string;
  }): Promise<{
    success: boolean;
    addedIssues: number;
    failed: Array<{ issue: string; reason: string }>;
    message: string;
  }> {
    return safeCall(async () => {
      const { succeeded, failed } = await this.sprintRepo.addIssues(
        data.sprintId,
        data.issueIds,
        data.projectId
      );
      const addedCount = succeeded.length;

      return {
        success: failed.length === 0,
        addedIssues: addedCount,
        failed,
        message:
          failed.length === 0
            ? `Added ${addedCount} issue(s) to sprint ${data.sprintId}`
            : `Added ${addedCount} of ${data.issueIds.length} issue(s) to sprint ${data.sprintId}; ${failed.length} failed`,
      };
    });
  }

  /**
   * Remove issues from an existing sprint.
   *
   * @param data - Sprint ID and issue IDs to remove
   * @returns Result with count of removed issues
   */
  async removeIssuesFromSprint(data: {
    sprintId: string;
    issueIds: string[];
    projectId?: string;
  }): Promise<{
    success: boolean;
    removedIssues: number;
    failed: Array<{ issue: string; reason: string }>;
    message: string;
  }> {
    return safeCall(async () => {
      const { succeeded, failed } = await this.sprintRepo.removeIssues(
        data.sprintId,
        data.issueIds,
        data.projectId
      );
      const removedCount = succeeded.length;

      return {
        success: failed.length === 0,
        removedIssues: removedCount,
        failed,
        message:
          failed.length === 0
            ? `Removed ${removedCount} issue(s) from sprint ${data.sprintId}`
            : `Removed ${removedCount} of ${data.issueIds.length} issue(s) from sprint ${data.sprintId}; ${failed.length} failed`,
      };
    });
  }

  /**
   * Get comprehensive metrics for a sprint.
   *
   * Calculates completion percentage, days remaining, and active status.
   *
   * @param id - Sprint ID
   * @param includeIssues - Whether to include full issue details
   * @returns Sprint metrics
   * @throws ResourceNotFoundError if sprint not found
   */
  async getSprintMetrics(
    id: string,
    includeIssues: boolean = false,
    projectId?: string
  ): Promise<SprintMetrics> {
    return safeCall(async () => {
      const sprint = await this.sprintRepo.findById(id, projectId);
      if (!sprint) {
        throw new ResourceNotFoundError(ResourceType.SPRINT, id);
      }

      // Totals come from the real project items of the iteration (GitHub issue
      // state), not from issue lookups that can fail or lag.
      const items = await this.sprintRepo.getSprintItems(id, projectId);
      const totalIssues = items.length;
      const completedIssues = items.filter((item) => item.state === "CLOSED").length;

      let issues: Issue[] = [];
      if (includeIssues) {
        const found = await Promise.all(
          items.map((item) => this.issueRepo.findById(String(item.issueNumber)))
        );
        issues = found.filter((issue: Issue | null): issue is Issue => issue !== null);
      }

      // Create immutable value object
      const metrics = SprintMetricsVO.create({
        sprintId: sprint.id,
        title: sprint.title,
        startDate: sprint.startDate,
        endDate: sprint.endDate,
        totalIssues,
        completedIssues,
        status: sprint.status,
        issues: includeIssues ? issues : undefined,
      });

      // Return the value object data (maintains backward compatibility)
      return {
        id: metrics.sprintId,
        title: metrics.title,
        startDate: metrics.startDate,
        endDate: metrics.endDate,
        totalIssues: metrics.totalIssues,
        completedIssues: metrics.completedIssues,
        remainingIssues: metrics.remainingIssues,
        completionPercentage: metrics.completionPercentage,
        status: metrics.status,
        issues: includeIssues ? issues : undefined,
        daysRemaining: metrics.daysRemaining,
        isActive: metrics.isActive,
      };
    });
  }

  /**
   * Create a sprint without automatic issue association.
   *
   * This is a simpler factory method compared to planSprint.
   * Use this when you want to create a sprint and manage issue
   * associations separately.
   *
   * @param data - Sprint configuration
   * @returns The created sprint
   */
  async createSprint(data: {
    title: string;
    description: string;
    startDate: string;
    endDate: string;
    issueIds?: string[];
    projectId?: string;
  }): Promise<Sprint> {
    return safeCall(async () => {
      const sprintData: CreateSprint = {
        title: data.title,
        description: data.description,
        startDate: data.startDate,
        endDate: data.endDate,
        status: ResourceStatus.PLANNED,
        projectId: data.projectId,
      };

      const createdSprint = await this.sprintRepo.create(sprintData);
      // Optional initial membership; failures are returned, not swallowed.
      if (data.issueIds && data.issueIds.length > 0) {
        const outcome = await this.sprintRepo.addIssues(
          createdSprint.id,
          data.issueIds.map((id) => id.toString()),
          data.projectId
        );
        return {
          ...createdSprint,
          issues: outcome.succeeded,
          failedIssues: outcome.failed,
        } as Sprint;
      }
      return createdSprint;
    });
  }

  /**
   * Delete a sprint: GitHub has no sprint object of its own, so this removes
   * the iteration from its project field. Items assigned to it lose that field
   * value. Irreversible. With `dryRun` nothing is changed and the result says
   * what a real delete would remove.
   *
   * @param data - The sprint (iteration) ID to delete
   * @throws ResourceNotFoundError if the sprint does not exist
   */
  async deleteSprint(data: {
    sprintId: string;
    projectId?: string;
    dryRun?: boolean;
  }): Promise<SprintDeletion> {
    return safeCall(async () => {
      const sprint = await this.sprintRepo.findById(data.sprintId, data.projectId);
      if (!sprint) {
        throw new ResourceNotFoundError(ResourceType.SPRINT, data.sprintId);
      }
      const items = await this.sprintRepo.getSprintItems(data.sprintId, data.projectId);
      const base = {
        sprintId: data.sprintId,
        title: sprint.title,
        assignedItems: items.length,
        openItems: items.filter((item) => item.state !== "CLOSED").length,
      };
      if (data.dryRun === true) {
        return {
          ...base,
          deleted: false,
          dryRun: true,
          message: `Dry run: deleting sprint '${sprint.title}' would clear its iteration from ${base.assignedItems} item(s) (${base.openItems} still open).`,
        };
      }
      await this.sprintRepo.delete(data.sprintId, data.projectId);
      return {
        ...base,
        deleted: true,
        dryRun: false,
        message: `Sprint '${sprint.title}' has been deleted`,
      };
    });
  }

  /**
   * List all sprints, optionally filtered by status.
   *
   * @param status - Filter by status: 'planned', 'active', 'completed', or 'all'
   * @returns Array of sprints
   */
  async listSprints(status: string = "all", projectId?: string): Promise<Sprint[]> {
    return safeCall(async () => {
      const sprints = await this.sprintRepo.findAll(undefined, projectId);

      if (status !== "all") {
        const targetStatus = parseResourceStatus(status, "sprint");
        return sprints.filter((sprint) => sprint.status === targetStatus);
      }

      // Return plain objects for MCP compatibility
      return sprints;
    });
  }

  /**
   * One page of the project's sprints as a `ListResult`: `limit` per page,
   * `cursor` from the previous page's `pageInfo.nextCursor`, `total` on the
   * first page. A sprint list is read in one piece, so paging only bounds the response.
   */
  async listSprintsPage(data: {
    projectId: string;
    status?: string;
    limit: number;
    cursor?: string;
    view?: ListView;
  }): Promise<ListResult<Sprint>> {
    return safeCall(async () => {
      const page = restPageFromCursor(data.cursor);
      const sprints = await this.listSprints(data.status ?? "all", data.projectId);
      const start = (page - 1) * data.limit;
      return listFromRestPage(sprints.slice(start, start + data.limit), {
        page,
        perPage: data.limit,
        hasNext: start + data.limit < sprints.length,
        total: sprints.length,
        view: data.view,
      });
    });
  }

  /**
   * One page of the items (issues) assigned to a sprint, as a `ListResult`.
   * @throws ResourceNotFoundError if the sprint does not exist
   */
  async listSprintItemsPage(data: {
    projectId: string;
    sprintId: string;
    limit: number;
    cursor?: string;
    view?: ListView;
  }): Promise<ListResult<SprintItem>> {
    return safeCall(async () => {
      const page = restPageFromCursor(data.cursor);
      const items = await this.sprintRepo.getSprintItems(data.sprintId, data.projectId);
      const start = (page - 1) * data.limit;
      return listFromRestPage(items.slice(start, start + data.limit), {
        page,
        perPage: data.limit,
        hasNext: start + data.limit < items.length,
        total: items.length,
        view: data.view,
      });
    });
  }

  /**
   * Get the currently active sprint.
   *
   * Returns the sprint that is currently in progress (active status
   * and current date is between start and end dates).
   *
   * @param includeIssues - Whether to include full issue details
   * @returns The current sprint or null if none active
   */
  async getCurrentSprint(
    includeIssues: boolean = true,
    projectId?: string
  ): Promise<Sprint | null> {
    return safeCall(async () => {
      const currentSprintData = await this.sprintRepo.findCurrent(projectId);

      if (!currentSprintData) {
        return null;
      }

      if (includeIssues) {
        // `get_current_sprint` advertises includeIssues (default true), so the
        // resolved issues have to come back with the sprint.
        const issues = await this.sprintRepo.getIssues(currentSprintData.id, projectId);
        return {
          ...currentSprintData,
          issueDetails: issues,
        } as Sprint & { issueDetails?: Issue[] };
      }

      // Return plain object for MCP compatibility
      return currentSprintData;
    });
  }
}
