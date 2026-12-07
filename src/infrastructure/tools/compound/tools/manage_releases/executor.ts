import { failedOutcome, okOutcome } from "../../../../../domain/contract";
import { ReleaseService } from "../../../../../services/ReleaseService";
import {
  GitHubReleaseRepository,
  type Release,
} from "../../../../github/repositories/GitHubReleaseRepository";
import { nextAction, projectList } from "../../shared/contract";
import { unknownAction } from "../../shared/errors";
import { getRepoFactory } from "../../shared/services";
import { type ManageReleasesArgs, manageReleasesTool } from "./schema";

const toSummary = ({ id, tagName, name, draft, prerelease, publishedAt, url }: Release) => ({
  id,
  tagName,
  name,
  draft,
  prerelease,
  publishedAt,
  url,
});

/** Self-constructed per call (ADR-006): the target repository can differ per call. */
function releaseService(args: { owner?: string; repo?: string }): ReleaseService {
  const factory = getRepoFactory(args);
  return new ReleaseService(new GitHubReleaseRepository(factory.getOctokit(), factory.getConfig()));
}

/** The repository the call named, passed on so a follow-up targets the same one. */
const scopeOf = ({ owner, repo }: { owner?: string; repo?: string }) => ({
  ...(owner ? { owner } : {}),
  ...(repo ? { repo } : {}),
});

export async function executeManageReleases(args: ManageReleasesArgs): Promise<unknown> {
  const svc = releaseService(args);
  const scope = scopeOf(args);

  switch (args.action) {
    case "create": {
      const result = await svc.createRelease({
        tagName: args.tagName,
        targetCommitish: args.targetCommitish,
        name: args.name,
        body: args.body,
        draft: args.draft,
        prerelease: args.prerelease,
        generateReleaseNotes: args.generateReleaseNotes,
      });
      if (!result.ok) return failedOutcome(result.code, { state: { message: result.message } });
      return okOutcome(result.value, {
        nextActions: [
          nextAction(
            manageReleasesTool,
            { action: "get", releaseId: result.value.id, ...scope },
            "Read the created release"
          ),
        ],
      });
    }
    case "list": {
      const page = await svc.listReleasesPage({ limit: args.limit, cursor: args.cursor });
      return projectList(page, args.view, toSummary);
    }
    case "get":
      return svc.getRelease(args.releaseId);
    case "update": {
      const result = await svc.updateRelease(args.releaseId, {
        tagName: args.tagName,
        targetCommitish: args.targetCommitish,
        name: args.name,
        body: args.body,
        draft: args.draft,
        prerelease: args.prerelease,
      });
      if (!result.ok) return failedOutcome(result.code, { state: { message: result.message } });
      return okOutcome(result.value, {
        nextActions: [
          nextAction(
            manageReleasesTool,
            { action: "get", releaseId: result.value.id, ...scope },
            "Read the updated release"
          ),
        ],
      });
    }
    case "delete": {
      const result = await svc.deleteRelease(args.releaseId, { dryRun: args.dryRun });
      if (!result.ok) return failedOutcome(result.code, { state: { message: result.message } });
      return okOutcome(result.value, {
        nextActions: result.value.dryRun
          ? [
              nextAction(
                manageReleasesTool,
                { action: "delete", releaseId: args.releaseId, dryRun: false, ...scope },
                `Delete release '${result.value.release.tagName}' (its git tag is kept)`
              ),
            ]
          : [
              nextAction(
                manageReleasesTool,
                { action: "list", ...scope },
                "Confirm the release is gone"
              ),
            ],
      });
    }
    case "get_latest": {
      const release = await svc.getLatestRelease();
      return release
        ? okOutcome(release)
        : okOutcome(undefined, {
            state: { hasRelease: false },
            nextActions: [
              nextAction(
                manageReleasesTool,
                { action: "list", ...scope },
                "List releases, drafts included, to see what exists"
              ),
            ],
          });
    }
    default:
      return unknownAction("manage_releases", (args as { action: string }).action);
  }
}
