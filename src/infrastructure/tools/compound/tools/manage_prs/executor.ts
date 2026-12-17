import {
  type ActionOutcome,
  failedOutcome,
  type NextAction,
  okOutcome,
} from "../../../../../domain/contract";
import type { Attempt } from "../../../../../services/utils/refusal";
import type { PullRequestDetails } from "../../../../github/repositories/GitHubPullRequestRepository";
import { nextAction, projectList } from "../../shared/contract";
import { notFoundGuidance, unknownAction } from "../../shared/errors";
import { repoScopeArgs, repoScopeOf } from "../../shared/repo-scope";
import { getPMS } from "../../shared/services";
import { type ManagePrsArgs, managePrsTool } from "./schema";

const toSummary = ({ number, title, state, draft, user, url }: PullRequestDetails) => ({
  number,
  title,
  state,
  draft,
  user,
  url,
});

const reviewSummary = ({ id, user, state }: { id: number; user: string; state: string }) => ({
  id,
  user,
  state,
});

/** The refusal of a failed attempt as an `ok:false` outcome (GitHub's explanation in `state.message`). */
function refused<T>(
  result: Extract<Attempt<unknown>, { ok: false }>,
  args: ManagePrsArgs,
  nextActions: NextAction[] = []
): ActionOutcome<T> {
  if (result.code !== "NOT_FOUND") {
    return failedOutcome(result.code, { state: { message: result.message }, nextActions });
  }
  const id = "pullNumber" in args ? args.pullNumber : undefined;
  const guidance = notFoundGuidance("manage_prs", id);
  return failedOutcome(result.code, {
    state: {
      message: result.message,
      hint:
        id === undefined
          ? "GitHub found no such repository, branch or pull request: check head, base and the repository, then retry."
          : `No pull request #${id} exists in this repository: it may be misspelled or in another repository. List the pull requests to find a valid number, then retry.`,
    },
    nextActions: [
      nextAction(
        managePrsTool,
        { action: "list", state: "all", ...repoScopeArgs(args) },
        "List the pull requests to find a valid number"
      ),
      ...guidance.nextActions,
    ],
  });
}

export async function executeManagePrs(args: ManagePrsArgs): Promise<unknown> {
  const svc = getPMS(repoScopeOf(args)).pullRequests;
  const scope = repoScopeArgs(args);

  switch (args.action) {
    case "create": {
      const result = await svc.createPullRequest({
        title: args.title,
        body: args.body,
        head: args.head,
        base: args.base,
        draft: args.draft,
      });
      if (!result.ok) return refused(result, args);
      return okOutcome(result.value, {
        nextActions: [
          nextAction(
            managePrsTool,
            { action: "get", pullNumber: result.value.number, ...scope },
            "Check the new pull request's state"
          ),
        ],
      });
    }
    case "get":
      return svc.getPullRequest({ pullNumber: args.pullNumber });
    case "list": {
      const page = await svc.listPullRequestsPage({
        state: args.state,
        limit: args.limit,
        cursor: args.cursor,
      });
      return projectList(page, args.view, toSummary);
    }
    case "update": {
      const result = await svc.updatePullRequest({
        pullNumber: args.pullNumber,
        title: args.title,
        body: args.body,
        state: args.state,
      });
      if (!result.ok) return refused(result, args);
      return okOutcome(result.value, {
        nextActions: [
          nextAction(
            managePrsTool,
            { action: "get", pullNumber: args.pullNumber, ...scope },
            "Read the updated pull request"
          ),
        ],
      });
    }
    case "merge": {
      const result = await svc.mergePullRequest({
        pullNumber: args.pullNumber,
        mergeMethod: args.mergeMethod,
        commitTitle: args.commitTitle,
        commitMessage: args.commitMessage,
        sha: args.sha,
        dryRun: args.dryRun,
      });
      const inspect = nextAction(
        managePrsTool,
        { action: "get", pullNumber: args.pullNumber, ...scope },
        "Inspect the pull request's state and head"
      );
      if (!result.ok) return refused(result, args, [inspect]);
      if (result.value.dryRun) {
        return okOutcome(result.value, {
          nextActions: result.value.wouldMerge
            ? [
                nextAction(
                  managePrsTool,
                  {
                    action: "merge",
                    pullNumber: args.pullNumber,
                    ...(args.mergeMethod ? { mergeMethod: args.mergeMethod } : {}),
                    sha: result.value.headSha,
                    dryRun: false,
                    ...scope,
                  },
                  "Nothing blocks the merge; merge the reviewed head"
                ),
              ]
            : [inspect],
        });
      }
      return okOutcome(result.value, { nextActions: [inspect] });
    }
    case "list_reviews": {
      const page = await svc.listPullRequestReviewsPage({
        pullNumber: args.pullNumber,
        limit: args.limit,
        cursor: args.cursor,
      });
      return projectList(page, args.view, reviewSummary);
    }
    case "create_review": {
      const result = await svc.createPullRequestReview({
        pullNumber: args.pullNumber,
        event: args.event,
        body: args.body,
        comments: args.comments,
      });
      if (!result.ok) return refused(result, args);
      return okOutcome(result.value, {
        nextActions: [
          nextAction(
            managePrsTool,
            { action: "list_reviews", pullNumber: args.pullNumber, ...scope },
            "See where the reviews of this pull request stand"
          ),
        ],
      });
    }
    default:
      return unknownAction("manage_prs", (args as { action: string }).action);
  }
}
