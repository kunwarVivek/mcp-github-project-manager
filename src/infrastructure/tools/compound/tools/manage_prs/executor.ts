import { need, unknownAction } from "../../shared/errors";
import { toPlain } from "../../shared/serialization";
import { getPMS } from "../../shared/services";
import type { ManagePrsArgs } from "./schema";

export async function executeManagePrs(args: ManagePrsArgs): Promise<unknown> {
  const { action, ...rest } = args;
  const svc = getPMS();
  const req = <T>(value: T | undefined | null, field: string): T =>
    need(value, field, "manage_prs", action);

  switch (action) {
    case "create":
      return toPlain(
        await svc.pullRequests.createPullRequest({
          title: req(rest.title, "title"),
          body: rest.body,
          head: req(rest.head, "head"),
          base: req(rest.base, "base"),
          draft: rest.draft,
        })
      );
    case "get":
      return toPlain(
        await svc.pullRequests.getPullRequest({ pullNumber: req(rest.pullNumber, "pullNumber") })
      );
    case "list":
      return toPlain(
        await svc.pullRequests.listPullRequests({ state: rest.state, limit: rest.perPage })
      );
    case "update":
      return toPlain(
        await svc.pullRequests.updatePullRequest({
          pullNumber: req(rest.pullNumber, "pullNumber"),
          title: rest.title,
          body: rest.body,
          state: rest.state === "all" ? undefined : rest.state,
        })
      );
    case "merge":
      return toPlain(
        await svc.pullRequests.mergePullRequest({
          pullNumber: req(rest.pullNumber, "pullNumber"),
          mergeMethod: rest.mergeMethod,
          commitTitle: rest.commitTitle,
          commitMessage: rest.commitMessage,
        })
      );
    case "list_reviews":
      return toPlain(
        await svc.pullRequests.listPullRequestReviews({
          pullNumber: req(rest.pullNumber, "pullNumber"),
        })
      );
    case "create_review":
      return toPlain(
        await svc.pullRequests.createPullRequestReview({
          pullNumber: req(rest.pullNumber, "pullNumber"),
          body: rest.body,
          event: req(rest.event, "event"),
          comments: rest.comments,
        })
      );
    default:
      unknownAction("manage_prs", action);
  }
}
