import { z } from "zod";
import { actionOutcomeSchema, listResultSchema } from "../../../../../domain/contract";
import { pagingInput } from "../../shared/contract";
import { repoScopeInput } from "../../shared/repo-scope";
import { defineAction, defineSpecTool } from "../../shared/spec";

/** A pull request as `list` shows it by default (`view: "summary"`). */
export const pullRequestSummarySchema = z.object({
  number: z.number().int(),
  title: z.string(),
  state: z.string(),
  draft: z.boolean(),
  user: z.string(),
  url: z.string(),
});

const pullRequestDetailSchema = pullRequestSummarySchema.extend({
  body: z.string(),
  head: z.string(),
  base: z.string(),
  merged: z.boolean(),
  updatedAt: z.string(),
});

/** A review as `list_reviews` shows it by default. */
export const reviewSummarySchema = z.object({
  id: z.number().int(),
  user: z.string(),
  state: z.string(),
});

const reviewDetailSchema = reviewSummarySchema.extend({ body: z.string() });

const pullNumber = z.number().int().positive().describe("Pull request number");

const createPr = defineAction({
  name: "create",
  effect: "write",
  summary: "Open a pull request from `head` into `base` and return its number and URL",
  input: z.strictObject({
    title: z.string().min(1).describe("Pull request title"),
    body: z.string().optional().describe("Description (markdown)"),
    head: z.string().min(1).describe("Branch with the changes (or `owner:branch` from a fork)"),
    base: z.string().min(1).describe("Branch to merge into"),
    draft: z.boolean().optional().describe("Open as a draft (default false)"),
    ...repoScopeInput,
  }),
  output: actionOutcomeSchema(
    z.object({
      number: z.number().int(),
      id: z.number().int(),
      title: z.string(),
      state: z.string(),
      url: z.string(),
    })
  ),
});

const getPr = defineAction({
  name: "get",
  effect: "read",
  summary: "Get one pull request in full (body, head and base branches, draft and merged state)",
  input: z.strictObject({ pullNumber, ...repoScopeInput }),
  output: pullRequestDetailSchema,
});

const listPrs = defineAction({
  name: "list",
  effect: "read",
  summary:
    "List pull requests of the repository, one page at a time (number, title, state, draft, author, url)",
  input: z.strictObject({
    state: z
      .enum(["open", "closed", "all"])
      .default("open")
      .describe("State filter (default open)"),
    ...repoScopeInput,
    ...pagingInput({ defaultLimit: 30, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([pullRequestSummarySchema, pullRequestDetailSchema])),
});

const updatePr = defineAction({
  name: "update",
  effect: "write",
  summary: "Change a pull request's title, body or open/closed state and return its new state",
  input: z.strictObject({
    pullNumber,
    title: z.string().min(1).optional().describe("New title"),
    body: z.string().optional().describe("New description"),
    state: z.enum(["open", "closed"]).optional().describe("Close or reopen the pull request"),
    ...repoScopeInput,
  }),
  output: actionOutcomeSchema(
    z.object({
      number: z.number().int(),
      title: z.string(),
      state: z.string(),
      url: z.string(),
    })
  ),
});

const mergePr = defineAction({
  name: "merge",
  effect: "destructive",
  summary:
    "Merge a pull request (merge, squash or rebase); `dryRun` reports whether it would merge and what blocks it without merging",
  input: z.strictObject({
    pullNumber,
    mergeMethod: z.enum(["merge", "squash", "rebase"]).optional().describe("Default merge"),
    commitTitle: z.string().optional().describe("Merge commit title"),
    commitMessage: z.string().optional().describe("Merge commit message"),
    sha: z
      .string()
      .min(7)
      .optional()
      .describe("Head SHA you reviewed; the merge is refused (HEAD_CHANGED) if the head moved"),
    dryRun: z.boolean().default(false).describe("Only report whether the merge would succeed"),
    ...repoScopeInput,
  }),
  output: actionOutcomeSchema(
    z.union([
      z.object({
        dryRun: z.literal(false),
        merged: z.literal(true),
        sha: z.string(),
        message: z.string(),
      }),
      z.object({
        dryRun: z.literal(true),
        merged: z.literal(false),
        wouldMerge: z.boolean(),
        reasons: z.array(z.string()),
        headSha: z.string(),
      }),
    ])
  ),
});

const listReviews = defineAction({
  name: "list_reviews",
  effect: "read",
  summary: "List the reviews of a pull request, one page at a time (reviewer, verdict)",
  input: z.strictObject({
    pullNumber,
    ...repoScopeInput,
    ...pagingInput({ defaultLimit: 30, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([reviewSummarySchema, reviewDetailSchema])),
});

const createReview = defineAction({
  name: "create_review",
  effect: "write",
  summary:
    "Submit a review (APPROVE, REQUEST_CHANGES or COMMENT); the last two need a body or inline comments",
  input: z.strictObject({
    pullNumber,
    event: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"]).describe("The review verdict"),
    body: z.string().optional().describe("Review summary"),
    comments: z
      .array(
        z.strictObject({
          path: z.string().min(1),
          position: z.number().int().positive().optional(),
          body: z.string().min(1),
        })
      )
      .optional()
      .describe("Inline comments on the diff"),
    ...repoScopeInput,
  }),
  output: actionOutcomeSchema(reviewDetailSchema),
});

export const managePrsTool = defineSpecTool("manage_prs", [
  createPr,
  getPr,
  listPrs,
  updatePr,
  mergePr,
  listReviews,
  createReview,
] as const);

export const managePrsSchema = managePrsTool.schema;

export type ManagePrsArgs = z.infer<typeof managePrsSchema>;
