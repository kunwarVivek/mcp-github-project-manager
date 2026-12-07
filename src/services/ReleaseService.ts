import { type ListResult, listFromRestPage, restPageFromCursor } from "../domain/contract";
import type {
  GitHubReleaseRepository,
  Release,
  ReleaseFields,
} from "../infrastructure/github/repositories/GitHubReleaseRepository";
import { mapErrorToMCPError } from "./utils/ErrorMapper";
import { type Attempt, attempt, refusalOf } from "./utils/refusal";
import { safeCall } from "./utils/safeCall";

/**
 * Service for GitHub releases of one repository.
 *
 * Expected GitHub refusals (unknown release, a tag that already has a release,
 * validation) come back as typed failures; anything else is thrown in the MCP
 * error contract. Deleting a release never deletes its git tag.
 */
export class ReleaseService {
  constructor(private readonly repo: GitHubReleaseRepository) {}

  /** One page of releases (newest first) as full entities. */
  async listReleasesPage(
    data: { limit?: number; cursor?: string } = {}
  ): Promise<ListResult<Release>> {
    return safeCall(async () => {
      const perPage = data.limit ?? 30;
      const page = restPageFromCursor(data.cursor);
      const result = await this.repo.listPage({ page, perPage });
      return listFromRestPage(result.items, { page, perPage, hasNext: result.hasNext });
    });
  }

  async getRelease(releaseId: number): Promise<Release> {
    return safeCall(() => this.repo.get(releaseId));
  }

  /** The latest published release, or null when the repository has none yet. */
  async getLatestRelease(): Promise<Release | null> {
    try {
      return await this.repo.getLatest();
    } catch (error) {
      if (refusalOf(error)?.code === "NOT_FOUND") return null;
      throw mapErrorToMCPError(error);
    }
  }

  async createRelease(
    data: ReleaseFields & { tagName: string; generateReleaseNotes?: boolean }
  ): Promise<Attempt<Release>> {
    return attempt(() => this.repo.create(data));
  }

  async updateRelease(releaseId: number, data: ReleaseFields): Promise<Attempt<Release>> {
    return attempt(() => this.repo.update(releaseId, data));
  }

  /** Deletes a release; with `dryRun` only reports the release that would be deleted. */
  async deleteRelease(
    releaseId: number,
    options: { dryRun?: boolean } = {}
  ): Promise<Attempt<{ deleted: boolean; dryRun: boolean; release: Release }>> {
    return attempt(async () => {
      const release = await this.repo.get(releaseId);
      if (options.dryRun) return { deleted: false, dryRun: true, release };
      await this.repo.delete(releaseId);
      return { deleted: true, dryRun: false, release };
    });
  }
}
