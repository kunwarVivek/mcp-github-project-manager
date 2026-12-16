import type { RestEndpointMethodTypes } from "@octokit/rest";
import { restHasNext } from "../../../domain/contract";
import { BaseGitHubRepository } from "./BaseRepository";

type CreateLabelParams = RestEndpointMethodTypes["issues"]["createLabel"]["parameters"];
type ListLabelsParams = RestEndpointMethodTypes["issues"]["listLabelsForRepo"]["parameters"];

/** A repository label. */
export interface RepositoryLabel {
  id: number;
  name: string;
  color: string;
  description: string;
}

/** REST access to the labels of the configured repository. */
export class GitHubLabelRepository extends BaseGitHubRepository {
  async create(data: {
    name: string;
    color?: string;
    description?: string;
  }): Promise<RepositoryLabel> {
    const label = await this.rest(
      (params: CreateLabelParams) => this.octokit.rest.issues.createLabel(params),
      {
        name: data.name,
        color: data.color?.replace("#", "") || "ededed",
        description: data.description || "",
      }
    );

    return {
      id: label.id,
      name: label.name,
      color: label.color,
      description: label.description || "",
    };
  }

  async list(limit = 100): Promise<RepositoryLabel[]> {
    const labels = await this.rest(
      (params: ListLabelsParams) => this.octokit.rest.issues.listLabelsForRepo(params),
      { per_page: limit },
      { idempotent: true }
    );

    return labels.map((label) => ({
      id: label.id,
      name: label.name,
      color: label.color,
      description: label.description || "",
    }));
  }

  /**
   * One page of labels. `hasNext` comes from the response's `Link` header and
   * is undefined when GitHub sent none (the caller then judges by page fill).
   */
  async listPage(options: {
    page: number;
    perPage: number;
  }): Promise<{ items: RepositoryLabel[]; hasNext?: boolean }> {
    const response = await this.executor.run(
      "rest",
      () =>
        this.octokit.rest.issues.listLabelsForRepo({
          owner: this.owner,
          repo: this.repo,
          per_page: options.perPage,
          page: options.page,
        }),
      "listing labels",
      { idempotent: true }
    );
    return {
      items: response.data.map((label) => ({
        id: label.id,
        name: label.name,
        color: label.color,
        description: label.description || "",
      })),
      hasNext: restHasNext(response.headers?.link),
    };
  }
}
