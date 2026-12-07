import type { ManageBranchesArgs } from "../../../schemas/branch-protection-schemas";
import { createGitHubFactory } from "../../../tool-factory";
import { unknownAction } from "../../shared/errors";

/**
 * Routes `manage_branches` compound-tool actions to the GitHub Branch
 * Protection REST endpoints directly via Octokit — branch protection has no
 * ProjectManagementService facade counterpart, unlike the other compound
 * tools above.
 */
export async function executeManageBranches(args: ManageBranchesArgs): Promise<unknown> {
  const { action, owner, repo, branch, ...rest } = args;
  const factory = createGitHubFactory(owner, repo);
  const octokit = factory.getOctokit();
  const config = factory.getConfig();

  switch (action) {
    case "get_protection": {
      if (!branch) throw new Error("branch is required for get_protection");
      const { data } = await octokit.rest.repos.getBranchProtection({
        owner: config.owner,
        repo: config.repo,
        branch,
      });
      return data;
    }

    case "update_protection": {
      if (!branch) throw new Error("branch is required for update_protection");
      // Omitted fields keep their current value: read the protection first and
      // merge, so a partial update never silently disables an existing rule.
      type Enabled = { enabled?: boolean } | undefined;
      type Protection = {
        required_status_checks?: { strict?: boolean; contexts?: string[] } | null;
        enforce_admins?: Enabled;
        required_pull_request_reviews?: {
          dismiss_stale_reviews?: boolean;
          require_code_owner_reviews?: boolean;
          required_approving_review_count?: number;
        } | null;
        restrictions?: {
          users?: { login: string }[];
          teams?: { slug: string }[];
          apps?: { slug: string }[];
        } | null;
        required_linear_history?: Enabled;
        allow_force_pushes?: Enabled;
        allow_deletions?: Enabled;
        block_creations?: Enabled;
        required_conversation_resolution?: Enabled;
        lock_branch?: Enabled;
        allow_fork_syncing?: Enabled;
      };
      let before: Protection = {};
      try {
        before = (
          await octokit.rest.repos.getBranchProtection({
            owner: config.owner,
            repo: config.repo,
            branch,
          })
        ).data as Protection;
      } catch (e) {
        if ((e as { status?: number }).status !== 404) throw e;
      }
      const cur = {
        required_status_checks: before.required_status_checks
          ? {
              strict: before.required_status_checks.strict,
              contexts: before.required_status_checks.contexts ?? [],
            }
          : null,
        enforce_admins: before.enforce_admins?.enabled ?? false,
        required_pull_request_reviews: before.required_pull_request_reviews
          ? {
              dismiss_stale_reviews: before.required_pull_request_reviews.dismiss_stale_reviews,
              require_code_owner_reviews:
                before.required_pull_request_reviews.require_code_owner_reviews,
              required_approving_review_count:
                before.required_pull_request_reviews.required_approving_review_count,
            }
          : null,
        restrictions: before.restrictions
          ? {
              users: (before.restrictions.users ?? []).map((u) => u.login),
              teams: (before.restrictions.teams ?? []).map((t) => t.slug),
              apps: (before.restrictions.apps ?? []).map((a) => a.slug),
            }
          : null,
        required_linear_history: before.required_linear_history?.enabled,
        allow_force_pushes: before.allow_force_pushes?.enabled,
        allow_deletions: before.allow_deletions?.enabled,
        block_creations: before.block_creations?.enabled,
        required_conversation_resolution: before.required_conversation_resolution?.enabled,
        lock_branch: before.lock_branch?.enabled,
        allow_fork_syncing: before.allow_fork_syncing?.enabled,
      };
      const given = rest as Record<string, unknown>;
      const pick = <K extends keyof typeof cur>(k: K) =>
        given[k] !== undefined ? given[k] : cur[k];
      const { data: after } = await octokit.rest.repos.updateBranchProtection({
        owner: config.owner,
        repo: config.repo,
        branch,
        required_status_checks: pick("required_status_checks"),
        enforce_admins: pick("enforce_admins"),
        required_pull_request_reviews: pick("required_pull_request_reviews"),
        restrictions: pick("restrictions"),
        required_linear_history: pick("required_linear_history"),
        allow_force_pushes: pick("allow_force_pushes"),
        allow_deletions: pick("allow_deletions"),
        block_creations: pick("block_creations"),
        required_conversation_resolution: pick("required_conversation_resolution"),
        lock_branch: pick("lock_branch"),
        allow_fork_syncing: pick("allow_fork_syncing"),
      } as never);
      // before/after diff: top-level keys whose value differs
      const beforeRec = before as Record<string, unknown>;
      const afterRec = after as Record<string, unknown>;
      const changed: Record<string, { before: unknown; after: unknown }> = {};
      for (const k of new Set([...Object.keys(beforeRec), ...Object.keys(afterRec)])) {
        if (k === "url") continue;
        if (JSON.stringify(beforeRec[k]) !== JSON.stringify(afterRec[k])) {
          changed[k] = { before: beforeRec[k], after: afterRec[k] };
        }
      }
      return { protection: after, changed };
    }

    case "delete_protection": {
      if (!branch) throw new Error("branch is required for delete_protection");
      await octokit.rest.repos.deleteBranchProtection({
        owner: config.owner,
        repo: config.repo,
        branch,
      });
      return { success: true, owner: config.owner, repo: config.repo, branch };
    }

    case "list_branches": {
      const { data } = await octokit.rest.repos.listBranches({
        owner: config.owner,
        repo: config.repo,
        protected: rest.protected,
        per_page: rest.perPage,
        page: rest.page,
      });
      return data;
    }

    default:
      unknownAction("manage_branches", action);
  }
}
