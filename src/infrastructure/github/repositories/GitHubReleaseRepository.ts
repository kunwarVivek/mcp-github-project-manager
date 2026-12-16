import { restHasNext } from "../../../domain/contract";
import { BaseGitHubRepository } from "./BaseRepository";

/** A GitHub release, curated from the REST payload. */
export interface Release {
  id: number;
  tagName: string;
  name: string;
  body: string;
  draft: boolean;
  prerelease: boolean;
  targetCommitish: string;
  createdAt: string;
  publishedAt: string | null;
  url: string;
  author: string;
  assetCount: number;
}

interface RawRelease {
  id: number;
  tag_name: string;
  name?: string | null;
  body?: string | null;
  draft: boolean;
  prerelease: boolean;
  target_commitish: string;
  created_at: string;
  published_at?: string | null;
  html_url: string;
  author?: { login: string } | null;
  assets?: unknown[];
}

function toRelease(raw: RawRelease): Release {
  return {
    id: raw.id,
    tagName: raw.tag_name,
    name: raw.name ?? "",
    body: raw.body ?? "",
    draft: raw.draft,
    prerelease: raw.prerelease,
    targetCommitish: raw.target_commitish,
    createdAt: raw.created_at,
    publishedAt: raw.published_at ?? null,
    url: raw.html_url,
    author: raw.author?.login ?? "unknown",
    assetCount: raw.assets?.length ?? 0,
  };
}

export interface ReleaseFields {
  tagName?: string;
  targetCommitish?: string;
  name?: string;
  body?: string;
  draft?: boolean;
  prerelease?: boolean;
}

/** REST access to the releases of the configured repository. */
export class GitHubReleaseRepository extends BaseGitHubRepository {
  private get scope() {
    return { owner: this.owner, repo: this.repo };
  }

  async listPage(options: {
    page: number;
    perPage: number;
  }): Promise<{ items: Release[]; hasNext?: boolean }> {
    const response = await this.executor.run(
      "rest",
      () =>
        this.octokit.rest.repos.listReleases({
          ...this.scope,
          per_page: options.perPage,
          page: options.page,
        }),
      "listing releases",
      { idempotent: true }
    );
    return { items: response.data.map(toRelease), hasNext: restHasNext(response.headers?.link) };
  }

  async get(releaseId: number): Promise<Release> {
    const response = await this.executor.run(
      "rest",
      () => this.octokit.rest.repos.getRelease({ ...this.scope, release_id: releaseId }),
      `getting release ${releaseId}`,
      { idempotent: true }
    );
    return toRelease(response.data);
  }

  async getLatest(): Promise<Release> {
    const response = await this.executor.run(
      "rest",
      () => this.octokit.rest.repos.getLatestRelease(this.scope),
      "getting the latest release",
      { idempotent: true }
    );
    return toRelease(response.data);
  }

  async create(
    data: ReleaseFields & { tagName: string; generateReleaseNotes?: boolean }
  ): Promise<Release> {
    const response = await this.executor.run(
      "rest",
      () =>
        this.octokit.rest.repos.createRelease({
          ...this.scope,
          tag_name: data.tagName,
          target_commitish: data.targetCommitish,
          name: data.name,
          body: data.body,
          draft: data.draft,
          prerelease: data.prerelease,
          generate_release_notes: data.generateReleaseNotes,
        }),
      "creating a release",
      { idempotent: false }
    );
    return toRelease(response.data);
  }

  async update(releaseId: number, data: ReleaseFields): Promise<Release> {
    const response = await this.executor.run(
      "rest",
      () =>
        this.octokit.rest.repos.updateRelease({
          ...this.scope,
          release_id: releaseId,
          tag_name: data.tagName,
          target_commitish: data.targetCommitish,
          name: data.name,
          body: data.body,
          draft: data.draft,
          prerelease: data.prerelease,
        }),
      `updating release ${releaseId}`,
      { idempotent: false }
    );
    return toRelease(response.data);
  }

  async delete(releaseId: number): Promise<void> {
    await this.executor.run(
      "rest",
      () => this.octokit.rest.repos.deleteRelease({ ...this.scope, release_id: releaseId }),
      `deleting release ${releaseId}`,
      { idempotent: false }
    );
  }
}
