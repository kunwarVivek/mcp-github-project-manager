import { z } from "zod";

export const managePrsSchema = z
  .object({
    action: z
      .enum(["create", "get", "list", "update", "merge", "list_reviews", "create_review"])
      .describe("The pull request operation to perform"),
    // Common
    pullNumber: z.number().optional(),
    // Create
    title: z.string().optional(),
    body: z.string().optional(),
    head: z.string().optional(),
    base: z.string().optional(),
    draft: z.boolean().optional(),
    // List
    state: z.enum(["open", "closed", "all"]).optional(),
    perPage: z.number().optional(),
    // Update
    // title, body already above
    // Merge
    commitTitle: z.string().optional(),
    commitMessage: z.string().optional(),
    mergeMethod: z.enum(["merge", "squash", "rebase"]).optional(),
    // Create review
    event: z.enum(["APPROVE", "REQUEST_CHANGES", "COMMENT"]).optional(),
    comments: z
      .array(
        z.object({
          path: z.string(),
          position: z.number().optional(),
          body: z.string(),
        })
      )
      .optional(),
  })
  .describe("Manage GitHub Pull Requests — create, update, merge, and reviews");

export type ManagePrsArgs = z.infer<typeof managePrsSchema>;
