import { connectionAfterFromCursor, type ListResult, listFromConnection } from "../domain/contract";
import type {
  LinkedRepositoriesPage,
  LinkedRepository,
  LinkedTeam,
  LinkedTeamsPage,
  ProjectLinkingRepository,
} from "../domain/project-template-linking-types";
import { ResourceType } from "../domain/resource-types";
import type { ProjectItem } from "../domain/types";
import type { GitHubRepositoryFactory } from "../infrastructure/github/GitHubRepositoryFactory";
import { safeCall } from "./utils/safeCall";

/**
 * ProjectLinkingService handles project linking operations:
 * - Add issues/PRs to projects
 * - Remove items from projects
 * - Archive/unarchive items
 * - List project items
 * - Link/unlink repositories and teams, list linked repositories/teams
 *
 * Extracted from ProjectManagementService for better separation of concerns.
 */
export class ProjectLinkingService {
  private readonly factory: GitHubRepositoryFactory;

  constructor(factory: GitHubRepositoryFactory) {
    this.factory = factory;
  }

  private get linkingRepo(): ProjectLinkingRepository {
    return this.factory.createProjectLinkingRepository();
  }

  // Project Item Operations
  async addProjectItem(data: {
    projectId: string;
    contentId: string;
    contentType: "issue" | "pull_request";
  }): Promise<ProjectItem> {
    return safeCall(async () => {
      const added = await this.linkingRepo.addItem(data.projectId, data.contentId);

      const resourceType =
        data.contentType === "issue" ? ResourceType.ISSUE : ResourceType.PULL_REQUEST;

      return {
        id: added.itemId,
        contentId: added.contentId,
        contentType: resourceType,
        projectId: data.projectId,
        fieldValues: {},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    });
  }

  async removeProjectItem(data: {
    projectId: string;
    itemId: string;
  }): Promise<{ success: boolean; message: string }> {
    return safeCall(async () => {
      await this.linkingRepo.removeItem(data.projectId, data.itemId);
      return {
        success: true,
        message: `Item ${data.itemId} has been removed from project ${data.projectId}`,
      };
    });
  }

  async archiveProjectItem(data: {
    projectId: string;
    itemId: string;
  }): Promise<{ success: boolean; message: string }> {
    return safeCall(async () => {
      await this.linkingRepo.archiveItem(data.projectId, data.itemId);
      return {
        success: true,
        message: `Item ${data.itemId} has been archived in project ${data.projectId}`,
      };
    });
  }

  async unarchiveProjectItem(data: {
    projectId: string;
    itemId: string;
  }): Promise<{ success: boolean; message: string }> {
    return safeCall(async () => {
      await this.linkingRepo.unarchiveItem(data.projectId, data.itemId);
      return {
        success: true,
        message: `Item ${data.itemId} has been unarchived in project ${data.projectId}`,
      };
    });
  }

  async listProjectItems(data: { projectId: string; limit?: number }): Promise<ProjectItem[]> {
    return safeCall(() => this.linkingRepo.listItems(data.projectId, data.limit || 50));
  }

  /**
   * One page of a project's items as a `ListResult` (GitHub's order). `cursor`
   * is the previous page's `pageInfo.nextCursor`; `total` is the project's item
   * count on the first page. Right after `addProjectItem` an item can be missing
   * for a few seconds (GitHub is eventually consistent).
   */
  async listProjectItemsPage(data: {
    projectId: string;
    limit: number;
    cursor?: string;
  }): Promise<ListResult<ProjectItem>> {
    return safeCall(async () => {
      const page = await this.linkingRepo.listItemsPage(data.projectId, {
        limit: data.limit,
        after: connectionAfterFromCursor(data.cursor),
      });
      return listFromConnection(page, (item) => item, { cursor: data.cursor });
    });
  }

  // Repository / team links
  async linkProjectToRepository(data: {
    projectId: string;
    owner: string;
    repo: string;
  }): Promise<LinkedRepository> {
    return safeCall(() => this.linkingRepo.linkRepository(data.projectId, data.owner, data.repo));
  }

  async unlinkProjectFromRepository(data: {
    projectId: string;
    owner: string;
    repo: string;
  }): Promise<{ success: boolean; message: string }> {
    return safeCall(async () => {
      await this.linkingRepo.unlinkRepository(data.projectId, data.owner, data.repo);
      return {
        success: true,
        message: `Successfully unlinked repository ${data.owner}/${data.repo} from project`,
      };
    });
  }

  async linkProjectToTeam(data: {
    projectId: string;
    org: string;
    teamSlug: string;
  }): Promise<LinkedTeam> {
    return safeCall(() => this.linkingRepo.linkTeam(data.projectId, data.org, data.teamSlug));
  }

  async unlinkProjectFromTeam(data: {
    projectId: string;
    org: string;
    teamSlug: string;
  }): Promise<{ success: boolean; message: string }> {
    return safeCall(async () => {
      await this.linkingRepo.unlinkTeam(data.projectId, data.org, data.teamSlug);
      return {
        success: true,
        message: `Successfully unlinked team ${data.teamSlug} from project`,
      };
    });
  }

  async listLinkedRepositories(data: {
    projectId: string;
    first?: number;
    after?: string;
  }): Promise<LinkedRepositoriesPage> {
    return safeCall(() =>
      this.linkingRepo.listRepositories({
        projectId: data.projectId,
        first: data.first ?? 20,
        after: data.after,
      })
    );
  }

  async listLinkedTeams(data: {
    projectId: string;
    first?: number;
    after?: string;
  }): Promise<LinkedTeamsPage> {
    return safeCall(() =>
      this.linkingRepo.listTeams({
        projectId: data.projectId,
        first: data.first ?? 20,
        after: data.after,
      })
    );
  }

  /** One page of the repositories linked to a project as a `ListResult`; `total` on the first page. */
  async listLinkedRepositoriesPage(data: {
    projectId: string;
    limit: number;
    cursor?: string;
  }): Promise<ListResult<LinkedRepository>> {
    return safeCall(async () => {
      const page = await this.linkingRepo.listRepositories({
        projectId: data.projectId,
        first: data.limit,
        after: connectionAfterFromCursor(data.cursor),
      });
      return listFromConnection(
        { nodes: page.repositories, pageInfo: page.pageInfo, totalCount: page.totalCount },
        (repository) => repository,
        { cursor: data.cursor }
      );
    });
  }

  /** One page of the teams linked to a project as a `ListResult`; `total` on the first page. */
  async listLinkedTeamsPage(data: {
    projectId: string;
    limit: number;
    cursor?: string;
  }): Promise<ListResult<LinkedTeam>> {
    return safeCall(async () => {
      const page = await this.linkingRepo.listTeams({
        projectId: data.projectId,
        first: data.limit,
        after: connectionAfterFromCursor(data.cursor),
      });
      return listFromConnection(
        { nodes: page.teams, pageInfo: page.pageInfo, totalCount: page.totalCount },
        (team) => team,
        { cursor: data.cursor }
      );
    });
  }
}
