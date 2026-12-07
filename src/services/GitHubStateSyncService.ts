import { ResourceType, type SyncMetadata } from "../domain/resource-types";
import type { ResourceCache } from "../infrastructure/cache/ResourceCache";
import type { GitHubRepositoryFactory } from "../infrastructure/github/GitHubRepositoryFactory";
import { getLogger, type ILogger } from "../infrastructure/logger";
import type { FilePersistenceAdapter } from "../infrastructure/persistence/FilePersistenceAdapter";

// SyncMetadata moved to domain/resource-types to break the infra->service cycle.
export type { SyncMetadata };

export interface SyncResult {
  success: boolean;
  syncedResources: number;
  errors: string[];
  duration: number;
  skippedResources: number;
}

export interface SyncOptions {
  timeout: number;
  resourceTypes: ResourceType[];
  forceSync: boolean;
  batchSize: number;
}

/** The subset of ResourceCache the sync service uses (structurally satisfied by ResourceCache). */
export type SyncResourceCache = Pick<ResourceCache, "get" | "set">;

/** The subset of FilePersistenceAdapter the sync service uses. */
export type SyncMetadataStore = Pick<FilePersistenceAdapter, "loadMetadata" | "saveMetadata">;

export class GitHubStateSyncService {
  private readonly logger: ILogger;
  private readonly cache: SyncResourceCache;
  private readonly persistence: SyncMetadataStore;
  private readonly factory: GitHubRepositoryFactory;
  private syncInProgress = false;
  private lastSyncTime?: Date;

  constructor(
    factory: GitHubRepositoryFactory,
    cache: SyncResourceCache,
    persistence: SyncMetadataStore,
    logger?: ILogger
  ) {
    this.factory = factory;
    this.cache = cache;
    this.persistence = persistence;
    this.logger = logger ?? getLogger("GitHubStateSyncService");
  }

  /**
   * Perform initial sync on server startup
   */
  async performInitialSync(timeout: number = 30000): Promise<SyncResult> {
    if (this.syncInProgress) {
      throw new Error("Sync already in progress");
    }

    this.syncInProgress = true;
    const startTime = Date.now();
    const result: SyncResult = {
      success: false,
      syncedResources: 0,
      errors: [],
      duration: 0,
      skippedResources: 0,
    };

    try {
      this.logger.info("Starting initial GitHub state sync...");

      // Load existing metadata from persistence
      const existingMetadata = await this.persistence.loadMetadata();
      this.logger.info(`Loaded ${existingMetadata.length} existing resource metadata entries`);

      // Set up timeout
      const timeoutPromise = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("Sync timeout exceeded")), timeout);
      });

      // Perform sync with timeout
      const syncPromise = this.performSyncInternal(existingMetadata);
      const syncResult = await Promise.race([syncPromise, timeoutPromise]);

      Object.assign(result, syncResult);
      result.success = true;
      this.lastSyncTime = new Date();

      this.logger.info(
        `Initial sync completed: ${result.syncedResources} resources synced, ${result.skippedResources} skipped`
      );
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Unknown sync error";
      result.errors.push(errorMessage);
      this.logger.error("Initial sync failed:", error);
    } finally {
      result.duration = Date.now() - startTime;
      this.syncInProgress = false;
    }

    return result;
  }

  /**
   * Sync specific resource type
   */
  async syncResourceType(type: ResourceType, forceSync = false): Promise<void> {
    this.logger.info(`Syncing resource type: ${type} (forceSync=${forceSync})`);

    try {
      if (forceSync) {
        // Brute-force: re-fetch everything regardless of freshness
        switch (type) {
          case ResourceType.PROJECT:
            await this.syncProjects();
            break;
          case ResourceType.MILESTONE:
            await this.syncMilestones();
            break;
          case ResourceType.ISSUE:
            await this.syncIssues();
            break;
          case ResourceType.SPRINT:
            await this.syncSprints();
            break;
          default:
            this.logger.warn(`Unknown resource type for sync: ${type}`);
        }
      } else {
        // Incremental: use metadata freshness checks to skip up-to-date resources
        const allMetadata = await this.persistence.loadMetadata();
        const typeMetadata = allMetadata.filter((m) => m.resourceType === type);
        const result = await this.syncResourceTypeWithMetadata(type, typeMetadata);
        this.logger.info(
          `Incremental sync for ${type}: ${result.synced} synced, ${result.skipped} skipped`
        );
      }
    } catch (error) {
      this.logger.error(`Failed to sync resource type ${type}:`, error);
      throw error;
    }
  }

  /**
   * Check which resources need syncing based on metadata
   */
  async checkResourceChanges(metadata: SyncMetadata[]): Promise<string[]> {
    const changedResources: string[] = [];

    for (const meta of metadata) {
      try {
        const needsSync = await this.needsSync(meta);
        if (needsSync) {
          changedResources.push(meta.resourceId);
        }
      } catch (error) {
        this.logger.warn(`Failed to check changes for resource ${meta.resourceId}:`, error);
        // Include in changed resources to be safe
        changedResources.push(meta.resourceId);
      }
    }

    return changedResources;
  }

  /**
   * Check if a resource needs syncing
   */
  private async needsSync(metadata: SyncMetadata): Promise<boolean> {
    // If no sync time recorded, needs sync
    if (!metadata.syncedAt) {
      return true;
    }

    // If resource not in cache, needs sync
    const cached = await this.cache.get(metadata.resourceType, metadata.resourceId);
    if (!cached) {
      return true;
    }

    // Check if cache entry is stale (older than 5 minutes)
    const cacheAge = Date.now() - new Date(metadata.syncedAt).getTime();
    const maxCacheAge = 5 * 60 * 1000; // 5 minutes

    return cacheAge > maxCacheAge;
  }

  /**
   * Internal sync implementation
   */
  private async performSyncInternal(
    existingMetadata: SyncMetadata[]
  ): Promise<Partial<SyncResult>> {
    const result: Partial<SyncResult> = {
      syncedResources: 0,
      errors: [],
      skippedResources: 0,
    };

    // Group metadata by resource type
    const metadataByType = this.groupMetadataByType(existingMetadata);

    // Sync each resource type
    const resourceTypes = [
      ResourceType.PROJECT,
      ResourceType.MILESTONE,
      ResourceType.ISSUE,
      ResourceType.SPRINT,
    ];

    for (const type of resourceTypes) {
      try {
        const typeMetadata = metadataByType.get(type) || [];
        const syncCount = await this.syncResourceTypeWithMetadata(type, typeMetadata);
        result.syncedResources = (result.syncedResources || 0) + syncCount.synced;
        result.skippedResources = (result.skippedResources || 0) + syncCount.skipped;
      } catch (error) {
        const errorMessage = `Failed to sync ${type}: ${error instanceof Error ? error.message : "Unknown error"}`;
        result.errors?.push(errorMessage);
        this.logger.error(errorMessage, error);
      }
    }

    return result;
  }

  /**
   * Group metadata by resource type
   */
  private groupMetadataByType(metadata: SyncMetadata[]): Map<ResourceType, SyncMetadata[]> {
    const grouped = new Map<ResourceType, SyncMetadata[]>();

    for (const meta of metadata) {
      const group = grouped.get(meta.resourceType);
      if (group) {
        group.push(meta);
      } else {
        grouped.set(meta.resourceType, [meta]);
      }
    }

    return grouped;
  }

  /**
   * Sync resource type with existing metadata
   */
  private async syncResourceTypeWithMetadata(
    type: ResourceType,
    metadata: SyncMetadata[]
  ): Promise<{ synced: number; skipped: number }> {
    let synced = 0;
    let skipped = 0;

    // Check which resources need syncing
    const resourcesNeedingSync = await this.checkResourceChanges(metadata);

    this.logger.info(
      `${type}: ${resourcesNeedingSync.length} resources need syncing out of ${metadata.length} total`
    );

    // Sync resources that need updating
    for (const resourceId of resourcesNeedingSync) {
      try {
        await this.syncSingleResource(type, resourceId);
        synced++;
      } catch (error) {
        this.logger.warn(`Failed to sync ${type} ${resourceId}:`, error);
        // Continue with other resources
      }
    }

    skipped = metadata.length - resourcesNeedingSync.length;
    return { synced, skipped };
  }

  /**
   * Sync a single resource
   */
  private async syncSingleResource(type: ResourceType, resourceId: string): Promise<void> {
    switch (type) {
      case ResourceType.PROJECT: {
        const projectRepo = this.factory.createProjectRepository();
        const project = await projectRepo.findById(resourceId);
        if (project) {
          await this.cache.set(type, resourceId, project);
          await this.updateMetadata(type, resourceId, project);
        }
        break;
      }
      case ResourceType.MILESTONE: {
        const milestoneRepo = this.factory.createMilestoneRepository();
        const milestone = await milestoneRepo.findById(resourceId);
        if (milestone) {
          await this.cache.set(type, milestone.id.toString(), milestone);
          await this.updateMetadata(type, milestone.id.toString(), milestone);
        }
        break;
      }
      case ResourceType.ISSUE: {
        const issueRepo = this.factory.createIssueRepository();
        const issue = await issueRepo.findById(resourceId);
        if (issue) {
          await this.cache.set(type, issue.id.toString(), issue);
          await this.updateMetadata(type, issue.id.toString(), issue);
        }
        break;
      }
      case ResourceType.SPRINT: {
        const projectId = this.factory.getConfig().projectId;
        if (!projectId) {
          this.logger.debug("Skipping sprint sync: no default projectId configured", {
            resourceId,
          });
          break;
        }
        const sprintRepo = this.factory.createSprintRepository();
        const sprint = await sprintRepo.findById(resourceId, projectId);
        if (sprint) {
          await this.cache.set(type, resourceId, sprint);
          await this.updateMetadata(type, resourceId, sprint);
        }
        break;
      }
    }
  }

  /**
   * Update metadata for a resource
   */
  private async updateMetadata(
    type: ResourceType,
    resourceId: string,
    resource: { updatedAt?: string; version?: number }
  ): Promise<void> {
    const metadata: SyncMetadata = {
      resourceId,
      resourceType: type,
      lastModified: resource.updatedAt || new Date().toISOString(),
      version: resource.version || 1,
      syncedAt: new Date().toISOString(),
    };

    await this.persistence.saveMetadata(metadata);
  }

  /**
   * Sync all projects
   */
  private async syncProjects(): Promise<void> {
    const projectRepo = this.factory.createProjectRepository();
    const projects = await projectRepo.findAll();

    for (const project of projects) {
      await this.cache.set(ResourceType.PROJECT, project.id, project);
      await this.updateMetadata(ResourceType.PROJECT, project.id, project);
    }
  }

  /**
   * Sync all milestones
   */
  private async syncMilestones(): Promise<void> {
    const milestoneRepo = this.factory.createMilestoneRepository();
    const milestones = await milestoneRepo.findAll();

    for (const milestone of milestones) {
      await this.cache.set(ResourceType.MILESTONE, milestone.id.toString(), milestone);
      await this.updateMetadata(ResourceType.MILESTONE, milestone.id.toString(), milestone);
    }
  }

  /**
   * Sync all issues
   */
  private async syncIssues(): Promise<void> {
    const issueRepo = this.factory.createIssueRepository();
    const issues = await issueRepo.findAll();

    for (const issue of issues) {
      await this.cache.set(ResourceType.ISSUE, issue.id.toString(), issue);
      await this.updateMetadata(ResourceType.ISSUE, issue.id.toString(), issue);
    }
  }

  /**
   * Sync all sprints
   */
  private async syncSprints(): Promise<void> {
    // Sprints are iterations of a specific project; without a configured
    // project there is nothing to sync.
    const projectId = this.factory.getConfig().projectId;
    if (!projectId) {
      this.logger.debug("Skipping sprint sync: no default projectId configured");
      return;
    }
    const sprintRepo = this.factory.createSprintRepository();
    const sprints = await sprintRepo.findAll(undefined, projectId);

    for (const sprint of sprints) {
      await this.cache.set(ResourceType.SPRINT, sprint.id, sprint);
      await this.updateMetadata(ResourceType.SPRINT, sprint.id, sprint);
    }
  }

  /**
   * Get sync status
   */
  getSyncStatus(): { inProgress: boolean; lastSyncTime?: Date } {
    return {
      inProgress: this.syncInProgress,
      lastSyncTime: this.lastSyncTime,
    };
  }
}
