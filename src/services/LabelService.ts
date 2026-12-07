import { type ListResult, listFromRestPage, restPageFromCursor } from "../domain/contract";
import type { GitHubRepositoryFactory } from "../infrastructure/github/GitHubRepositoryFactory";
import type {
  GitHubLabelRepository,
  RepositoryLabel,
} from "../infrastructure/github/repositories/GitHubLabelRepository";
import { safeCall } from "./utils/safeCall";

/**
 * Service for managing GitHub repository labels.
 *
 * Handles:
 * - Creating new labels with custom colors and descriptions
 * - Listing all labels in a repository
 *
 * Can be instantiated directly with a GitHubRepositoryFactory or via dependency injection.
 */
export class LabelService {
  private readonly factory: GitHubRepositoryFactory;

  constructor(factory: GitHubRepositoryFactory) {
    this.factory = factory;
  }

  private get labelRepo(): GitHubLabelRepository {
    return this.factory.createLabelRepository();
  }

  async createLabel(data: {
    name: string;
    color?: string;
    description?: string;
  }): Promise<{ id: number; name: string; color: string; description: string }> {
    return safeCall(async () => this.labelRepo.create(data));
  }

  async listLabels(data: { limit?: number } = {}): Promise<
    Array<{
      id: number;
      name: string;
      color: string;
      description: string;
    }>
  > {
    return safeCall(async () => this.labelRepo.list(data.limit || 100));
  }

  /**
   * One page of labels as a `ListResult` of full entities. `cursor` is the
   * `pageInfo.nextCursor` of a previous page; a malformed one is a
   * `ValidationError`, never a silent restart from page 1.
   */
  async listLabelsPage(
    data: { limit?: number; cursor?: string } = {}
  ): Promise<ListResult<RepositoryLabel>> {
    return safeCall(async () => {
      const perPage = data.limit ?? 100;
      const page = restPageFromCursor(data.cursor);
      const result = await this.labelRepo.listPage({ page, perPage });
      return listFromRestPage(result.items, { page, perPage, hasNext: result.hasNext });
    });
  }
}
