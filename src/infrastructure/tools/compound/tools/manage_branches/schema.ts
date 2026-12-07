import { z } from "zod";
import { actionOutcomeSchema, listResultSchema } from "../../../../../domain/contract";
import { pagingInput } from "../../shared/contract";
import { repoScopeInput } from "../../shared/repo-scope";
import { defineAction, defineSpecTool } from "../../shared/spec";

const branch = z.string().min(1).describe("Branch name");

/** Actor allow-list (logins, team slugs, app slugs) for dismissal and bypass rules. */
const actorListSchema = z.strictObject({
  users: z.array(z.string()).optional(),
  teams: z.array(z.string()).optional(),
  apps: z.array(z.string()).optional(),
});

/** Who may push; Octokit requires `users` and `teams` (possibly empty). */
const pushRestrictionsSchema = z.strictObject({
  users: z.array(z.string()),
  teams: z.array(z.string()),
  apps: z.array(z.string()).optional(),
});

/**
 * The protection rules, in the shape GitHub's update takes. Omitted rules keep
 * their current value; `null` disables a rule.
 */
const rulesShape = {
  required_status_checks: z
    .strictObject({
      strict: z.boolean().describe("Require branches to be up to date before merging"),
      contexts: z.array(z.string()).describe("Status check names that must pass"),
      checks: z
        .array(z.strictObject({ context: z.string(), app_id: z.number().int().optional() }))
        .optional(),
    })
    .nullable()
    .optional()
    .describe("Required status checks; null disables the requirement"),
  enforce_admins: z
    .boolean()
    .nullable()
    .optional()
    .describe("Apply the rules to repository admins too; null disables"),
  required_pull_request_reviews: z
    .strictObject({
      dismissal_restrictions: actorListSchema.optional(),
      dismiss_stale_reviews: z.boolean().optional(),
      require_code_owner_reviews: z.boolean().optional(),
      required_approving_review_count: z.number().int().min(0).max(6).optional(),
      require_last_push_approval: z.boolean().optional(),
      bypass_pull_request_allowances: actorListSchema.optional(),
    })
    .nullable()
    .optional()
    .describe("Required pull request reviews; null disables the requirement"),
  restrictions: pushRestrictionsSchema
    .nullable()
    .optional()
    .describe("Restrict who can push (organization repositories); null removes the restriction"),
  required_linear_history: z.boolean().optional(),
  allow_force_pushes: z.boolean().nullable().optional(),
  allow_deletions: z.boolean().optional(),
  block_creations: z.boolean().optional(),
  required_conversation_resolution: z.boolean().optional(),
  lock_branch: z.boolean().optional(),
  allow_fork_syncing: z.boolean().optional(),
};

const rulesSchema = z.strictObject(rulesShape);

const changesSchema = z.record(z.string(), z.object({ before: z.unknown(), after: z.unknown() }));

/** A branch as `list_branches` shows it by default (`view: "summary"`). */
export const branchSummarySchema = z.object({ name: z.string(), protected: z.boolean() });

const branchDetailSchema = branchSummarySchema.extend({ commitSha: z.string() });

const getProtection = defineAction({
  name: "get_protection",
  effect: "read",
  summary:
    "Get a branch's protection rules in the shape `update_protection` takes; `protected: false` when it has none; PLAN_REQUIRED on a private repository of a free plan",
  input: z.strictObject({ ...repoScopeInput, branch }),
  output: actionOutcomeSchema(
    z.union([
      z.object({ protected: z.literal(true), rules: rulesSchema }),
      z.object({ protected: z.literal(false) }),
    ])
  ),
});

const updateProtection = defineAction({
  name: "update_protection",
  effect: "write",
  summary:
    "Set protection rules on a branch; rules you omit keep their current value, null disables one; `dryRun` returns the changes without applying them",
  input: z.strictObject({
    ...repoScopeInput,
    branch,
    ...rulesShape,
    dryRun: z.boolean().default(false).describe("Only report what would change"),
  }),
  output: actionOutcomeSchema(
    z.object({
      applied: z.boolean(),
      dryRun: z.boolean(),
      changes: changesSchema,
      rules: rulesSchema,
    })
  ),
});

const deleteProtection = defineAction({
  name: "delete_protection",
  effect: "destructive",
  summary:
    "Remove all protection from a branch and return the rules that were removed; `dryRun` returns them without removing; NOT_PROTECTED when there is none",
  input: z.strictObject({
    ...repoScopeInput,
    branch,
    dryRun: z.boolean().default(false).describe("Only report what would be removed"),
  }),
  output: actionOutcomeSchema(
    z.object({ deleted: z.boolean(), dryRun: z.boolean(), rules: rulesSchema })
  ),
});

const listBranches = defineAction({
  name: "list_branches",
  effect: "read",
  summary: "List the repository's branches, one page at a time (name, protected)",
  input: z.strictObject({
    ...repoScopeInput,
    protected: z.boolean().optional().describe("Only protected branches"),
    ...pagingInput({ defaultLimit: 30, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([branchSummarySchema, branchDetailSchema])),
});

export const manageBranchesTool = defineSpecTool("manage_branches", [
  getProtection,
  updateProtection,
  deleteProtection,
  listBranches,
] as const);

export const manageBranchesSchema = manageBranchesTool.schema;

export type ManageBranchesArgs = z.infer<typeof manageBranchesSchema>;
