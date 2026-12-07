import type { ManageReleasesArgs } from "../../../schemas/release-schemas";
import { createGitHubFactory } from "../../../tool-factory";
import { unknownAction } from "../../shared/errors";
import { toPlain } from "../../shared/serialization";

export async function executeManageReleases(args: ManageReleasesArgs): Promise<unknown> {
  const { action, owner, repo, releaseId, ...rest } = args;
  const factory = createGitHubFactory(owner, repo);
  const octokit = factory.getOctokit();
  const { owner: repoOwner, repo: repoName } = factory.getConfig();
  const repoParams = { owner: repoOwner, repo: repoName };

  switch (action) {
    case "create": {
      const { tag_name, target_commitish, name, body, draft, prerelease, generate_release_notes } =
        rest;
      if (!tag_name) {
        throw new Error("tag_name is required for manage_releases create");
      }
      const { data } = await octokit.rest.repos.createRelease({
        ...repoParams,
        tag_name,
        target_commitish,
        name,
        body,
        draft,
        prerelease,
        generate_release_notes,
      });
      return toPlain(data);
    }
    case "list": {
      const { data } = await octokit.rest.repos.listReleases(repoParams);
      return toPlain(data);
    }
    case "get": {
      if (!releaseId) {
        throw new Error("releaseId is required for manage_releases get");
      }
      const { data } = await octokit.rest.repos.getRelease({
        ...repoParams,
        release_id: releaseId,
      });
      return toPlain(data);
    }
    case "update": {
      if (!releaseId) {
        throw new Error("releaseId is required for manage_releases update");
      }
      const { tag_name, target_commitish, name, body, draft, prerelease } = rest;
      const { data } = await octokit.rest.repos.updateRelease({
        ...repoParams,
        release_id: releaseId,
        tag_name,
        target_commitish,
        name,
        body,
        draft,
        prerelease,
      });
      return toPlain(data);
    }
    case "delete": {
      if (!releaseId) {
        throw new Error("releaseId is required for manage_releases delete");
      }
      await octokit.rest.repos.deleteRelease({ ...repoParams, release_id: releaseId });
      return { success: true, releaseId };
    }
    case "get_latest": {
      const { data } = await octokit.rest.repos.getLatestRelease(repoParams);
      return toPlain(data);
    }
    default:
      unknownAction("manage_releases", action);
  }
}
