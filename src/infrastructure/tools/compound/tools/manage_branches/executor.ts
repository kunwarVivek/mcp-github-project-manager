import { type ActionOutcome, okOutcome } from "../../../../../domain/contract";
import { countOf } from "../../../../../domain/text";
import {
  BranchProtectionService,
  type ProtectionRules,
} from "../../../../../services/BranchProtectionService";
import {
  type BranchInfo,
  GitHubBranchProtectionRepository,
} from "../../../../github/repositories/GitHubBranchProtectionRepository";
import { nextAction, projectList } from "../../shared/contract";
import { refusedOutcome, unknownAction } from "../../shared/errors";
import { getRepoFactory } from "../../shared/services";
import { type ManageBranchesArgs, manageBranchesTool } from "./schema";

const toSummary = ({ name, protected: isProtected }: BranchInfo) => ({
  name,
  protected: isProtected,
});

/** Self-constructed per call (ADR-006): the target repository can differ per call. */
function protectionService(args: { owner?: string; repo?: string }): BranchProtectionService {
  const factory = getRepoFactory(args);
  return new BranchProtectionService(
    new GitHubBranchProtectionRepository(factory.getOctokit(), factory.getConfig())
  );
}

const refused = (result: { code: string; message: string }, branch: string): ActionOutcome<never> =>
  refusedOutcome(result, "manage_branches", branch);

export async function executeManageBranches(args: ManageBranchesArgs): Promise<unknown> {
  const svc = protectionService(args);
  const scope = {
    ...(args.owner ? { owner: args.owner } : {}),
    ...(args.repo ? { repo: args.repo } : {}),
  };

  switch (args.action) {
    case "get_protection": {
      const result = await svc.getProtection(args.branch);
      if (!result.ok) return refused(result, args.branch);
      return okOutcome(result.value, {
        nextActions: result.value.protected
          ? []
          : [
              nextAction(
                manageBranchesTool,
                {
                  action: "update_protection",
                  branch: args.branch,
                  required_pull_request_reviews: { required_approving_review_count: 1 },
                  dryRun: true,
                  ...scope,
                },
                `'${args.branch}' is unprotected; preview requiring one approving review`
              ),
            ],
      });
    }
    case "update_protection": {
      const { action: _action, owner: _owner, repo: _repo, branch, dryRun, ...rules } = args;
      const result = await svc.updateProtection(branch, rules as ProtectionRules, { dryRun });
      if (!result.ok) return refused(result, args.branch);
      const changed = Object.keys(result.value.changes).length > 0;
      return okOutcome(result.value, {
        nextActions: result.value.dryRun
          ? changed
            ? [
                nextAction(
                  manageBranchesTool,
                  { ...args, dryRun: false },
                  `Apply the ${countOf(Object.keys(result.value.changes).length, "change")} to '${branch}'`
                ),
              ]
            : []
          : [
              nextAction(
                manageBranchesTool,
                { action: "get_protection", branch, ...scope },
                "Read back the protection now in force"
              ),
            ],
      });
    }
    case "delete_protection": {
      const result = await svc.deleteProtection(args.branch, { dryRun: args.dryRun });
      if (!result.ok) return refused(result, args.branch);
      return okOutcome(result.value, {
        nextActions: result.value.dryRun
          ? [
              nextAction(
                manageBranchesTool,
                { action: "delete_protection", branch: args.branch, dryRun: false, ...scope },
                `Remove all protection from '${args.branch}'`
              ),
            ]
          : [
              nextAction(
                manageBranchesTool,
                { action: "get_protection", branch: args.branch, ...scope },
                "Confirm the branch is unprotected"
              ),
            ],
      });
    }
    case "list_branches": {
      const page = await svc.listBranchesPage({
        protectedOnly: args.protected,
        limit: args.limit,
        cursor: args.cursor,
      });
      return projectList(page, args.view, toSummary);
    }
    default:
      return unknownAction("manage_branches", (args as { action: string }).action);
  }
}
