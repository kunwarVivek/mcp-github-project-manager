import { inject, injectable } from "tsyringe";
import {
  connectionAfterFromCursor,
  type ListResult,
  type ListView,
  listFromConnection,
} from "../domain/contract";
import { ResourceNotFoundError } from "../domain/errors";
import { ResourceStatus, ResourceType } from "../domain/resource-types";
import { countOf } from "../domain/text";
import type {
  CreateProject,
  Project,
  ProjectCollaborator,
  ProjectCollaboratorGrant,
} from "../domain/types";
import { filterByStatus, parseResourceStatus } from "../domain/utils/StatusParser";
import type { GitHubRepositoryFactory } from "../infrastructure/github/GitHubRepositoryFactory";
import type { GitHubProjectRepository } from "../infrastructure/github/repositories/GitHubProjectRepository";
import type { GitHubStatusUpdateRepository } from "../infrastructure/github/repositories/GitHubStatusUpdateRepository";
import type {
  StatusUpdate,
  StatusUpdateListResult,
  StatusUpdateOptions,
} from "../infrastructure/github/repositories/types";
import { safeCall } from "./utils/safeCall";

/**
 * Service for basic project CRUD operations.
 *
 * Handles:
 * - Create, read, update, delete operations for projects
 * - Listing projects with status filtering
 *
 * NOTE: More complex project operations (templates, linking, README management)
 * are handled by other specialized services.
 */
@injectable()
export class ProjectStatusService {
  constructor(@inject("GitHubRepositoryFactory") private factory: GitHubRepositoryFactory) {}

  private get projectRepo(): GitHubProjectRepository {
    return this.factory.createProjectRepository();
  }

  private get statusUpdateRepo(): GitHubStatusUpdateRepository {
    return this.factory.createStatusUpdateRepository();
  }

  /**
   * Create a new project.
   *
   * @param data - Project configuration (title, description, visibility)
   * @returns The created project
   */
  async createProject(data: {
    title: string;
    shortDescription?: string;
    /** User or organization login that owns the project; defaults to the configured owner. */
    owner?: string;
    visibility?: "private" | "public";
  }): Promise<Project> {
    return safeCall(async () => {
      const projectData: CreateProject = {
        title: data.title,
        shortDescription: data.shortDescription,
        owner: data.owner || this.factory.getConfig().owner,
        visibility: data.visibility || "private",
      };

      const project = await this.projectRepo.create(projectData);
      // Return plain object for MCP compatibility
      return project;
    });
  }

  /**
   * List projects with optional status filtering.
   *
   * @param status - Filter by status: 'active', 'closed', or 'all'
   * @param limit - Maximum number of projects to return
   * @returns Array of projects
   */
  async listProjects(status: string = "active", limit: number = 10): Promise<Project[]> {
    return safeCall(async () => {
      const projects = await this.projectRepo.findAll();

      // Filter by status if needed
      let filteredProjects = projects;
      if (status !== "all") {
        filteredProjects = filterByStatus(projects, status, "project");
      }

      // Return plain objects for MCP compatibility
      return filteredProjects.slice(0, limit);
    });
  }

  /**
   * One page of the repository's projects (newest first) as a `ListResult`.
   * `status` is applied on the edges while the page is filled, so a page holds
   * up to `limit` projects of that status; `total` is the repository's project
   * count of any state (first page) and is omitted when `status` filters.
   * `cursor` is the previous page's `pageInfo.nextCursor`.
   */
  async listProjectsPage(options: {
    status?: "active" | "closed" | "all";
    limit: number;
    cursor?: string;
  }): Promise<ListResult<Project>> {
    return safeCall(async () => {
      const status = options.status ?? "active";
      const page = await this.projectRepo.findPage({
        state: status,
        limit: options.limit,
        after: connectionAfterFromCursor(options.cursor),
      });
      return listFromConnection(
        { ...page, totalCount: status === "all" ? page.totalCount : undefined },
        (project) => project,
        { cursor: options.cursor }
      );
    });
  }

  /**
   * Get a single project by ID.
   *
   * @param projectId - The project ID
   * @returns The project or null if not found
   */
  async getProject(projectId: string): Promise<Project | null> {
    return safeCall(async () => {
      const project = await this.projectRepo.findById(projectId);
      // Return plain object for MCP compatibility
      return project;
    });
  }

  /**
   * Update an existing project.
   *
   * @param data - Project ID and fields to update
   * @returns The updated project
   */
  async updateProject(data: {
    projectId: string;
    title?: string;
    description?: string;
    visibility?: "private" | "public";
    status?: "active" | "closed";
  }): Promise<Project> {
    return safeCall(async () => {
      // Convert the status string to ResourceStatus enum
      let resourceStatus: ResourceStatus | undefined;
      if (data.status) {
        resourceStatus = parseResourceStatus(data.status, "project");
      }

      // Map the data to the domain model
      const projectData: Partial<Project> = {
        title: data.title,
        description: data.description,
        visibility: data.visibility,
        status: resourceStatus,
      };

      // Clean up undefined values
      Object.keys(projectData).forEach((key) => {
        if (projectData[key as keyof Partial<Project>] === undefined) {
          delete projectData[key as keyof Partial<Project>];
        }
      });

      const updatedProject = await this.projectRepo.update(data.projectId, projectData);
      // Return plain object for MCP compatibility
      return updatedProject;
    });
  }

  /**
   * Delete a project (irreversible; its items go with it).
   *
   * With `dryRun` nothing is deleted: the answer names the project and how many
   * items it holds, so the caller can decide.
   *
   * @param data - Project ID to delete
   * @returns Success result with message
   * @throws ResourceNotFoundError if a dry run names a project that does not exist
   */
  async deleteProject(data: { projectId: string; dryRun?: boolean }): Promise<{
    success: boolean;
    message: string;
    dryRun: boolean;
    itemCount?: number;
  }> {
    return safeCall(async () => {
      if (data.dryRun) {
        const project = await this.projectRepo.findById(data.projectId);
        if (!project) throw new ResourceNotFoundError(ResourceType.PROJECT, data.projectId);
        const items = await this.factory
          .createProjectLinkingRepository()
          .listItemsPage(data.projectId, { limit: 1 });
        return {
          success: true,
          dryRun: true,
          itemCount: items.totalCount,
          message: `Would delete project "${project.title}" (#${project.number}) with ${countOf(items.totalCount, "item")}.`,
        };
      }
      await this.projectRepo.delete(data.projectId);
      return {
        success: true,
        dryRun: false,
        message: `Project ${data.projectId} has been deleted`,
      };
    });
  }

  /**
   * Close a project (hidden from the active list, kept for reference).
   */
  async closeProject(projectId: string): Promise<Project> {
    return safeCall(() => this.projectRepo.update(projectId, { status: ResourceStatus.CLOSED }));
  }

  /**
   * Reopen a previously closed project.
   */
  async reopenProject(projectId: string): Promise<Project> {
    return safeCall(() => this.projectRepo.update(projectId, { status: ResourceStatus.ACTIVE }));
  }

  /**
   * Post a status update (ON_TRACK / AT_RISK / ...) on a project.
   */
  async createStatusUpdate(
    projectId: string,
    body: string,
    options?: StatusUpdateOptions
  ): Promise<StatusUpdate> {
    return safeCall(() => this.statusUpdateRepo.createStatusUpdate(projectId, body, options));
  }

  /**
   * List a project's status updates with pagination.
   */
  async listStatusUpdates(
    projectId: string,
    first = 10,
    after?: string
  ): Promise<StatusUpdateListResult> {
    return safeCall(() => this.statusUpdateRepo.listStatusUpdates(projectId, first, after));
  }

  /**
   * One page of a project's status updates (newest first) as a `ListResult`.
   * `cursor` is the `pageInfo.nextCursor` of the previous page; `total` is
   * reported on the first page. A foreign or malformed cursor is a `ValidationError`.
   */
  async listStatusUpdatesPage(
    projectId: string,
    options: { limit: number; cursor?: string; view?: ListView }
  ): Promise<ListResult<StatusUpdate>> {
    return safeCall(async () => {
      const after = connectionAfterFromCursor(options.cursor);
      const page = await this.statusUpdateRepo.listStatusUpdates(projectId, options.limit, after);
      return listFromConnection(
        {
          nodes: page.statusUpdates,
          pageInfo: page.pageInfo,
          totalCount: page.totalCount,
        },
        (statusUpdate) => statusUpdate,
        { cursor: options.cursor, view: options.view ?? "detail" }
      );
    });
  }

  /**
   * Get a single status update by node ID, or null when it does not exist.
   */
  async getStatusUpdate(statusUpdateId: string): Promise<StatusUpdate | null> {
    return safeCall(() => this.statusUpdateRepo.getStatusUpdate(statusUpdateId));
  }

  /**
   * Sets the roles of a project's collaborators.
   *
   * GitHub has no read path for collaborator roles, so this is a write-only
   * capability: the roles that were granted are the ones that come back.
   *
   * @param data - The project, the roles to grant and the organization that
   *   owns the teams
   * @returns The collaborators of the project, with the roles that were granted
   */
  async setProjectCollaborators(data: {
    projectId: string;
    org?: string;
    collaborators: ProjectCollaboratorGrant[];
  }): Promise<ProjectCollaborator[]> {
    return safeCall(async () => {
      return this.projectRepo.updateCollaborators(data.projectId, data.collaborators, data.org);
    });
  }
}
