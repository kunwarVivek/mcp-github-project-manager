import { z } from "zod";
import { cursorSchema, idempotencyKeySchema } from "../../shared/fragments";

export const manageIssuesSchema = z
  .object({
    action: z
      .enum([
        "create",
        "list",
        "get",
        "update",
        "create_comment",
        "update_comment",
        "delete_comment",
        "list_comments",
        "create_draft",
        "update_draft",
        "delete_draft",
        "convert_draft",
        "search_advanced",
        "add_sub_issue",
        "list_sub_issues",
        "get_parent_issue",
        "reprioritize_sub_issue",
        "remove_sub_issue",
        "list_dependencies",
        "add_blocker",
        "remove_blocker",
        "list_issue_types",
      ])
      .describe("The issue operation to perform"),
    idempotencyKey: idempotencyKeySchema,
    cursor: cursorSchema,
    // Common
    issueId: z.string().optional(),
    // Create / Update
    title: z.string().optional(),
    description: z.string().optional(),
    milestoneId: z.string().optional().nullable(),
    assignees: z.array(z.string()).optional(),
    labels: z.array(z.string()).optional(),
    priority: z.enum(["high", "medium", "low"]).optional(),
    type: z
      .string()
      .optional()
      .describe(
        "The issue type: a native organization issue type (its name or `IT_…` id) or one of bug/feature/enhancement/documentation for the label emulation"
      ),
    // Native dependencies
    blockingIssueId: z
      .string()
      .optional()
      .describe("The issue that blocks the given issue (native `blocked by` edge)"),
    dependencyDirection: z
      .enum(["blocked_by", "blocking"])
      .optional()
      .describe("`blocked_by` lists the issues that block this one, `blocking` the ones it blocks"),
    // List
    status: z.enum(["open", "closed", "all"]).optional(),
    milestone: z.string().optional(),
    assignee: z.string().optional(),
    sort: z.enum(["created", "updated", "comments"]).optional(),
    direction: z.enum(["asc", "desc"]).optional(),
    limit: z.number().optional(),
    // Comments
    issueNumber: z.number().optional(),
    commentId: z.number().optional(),
    body: z.string().optional(),
    perPage: z.number().optional(),
    // Draft issues
    projectId: z.string().optional(),
    draftIssueId: z.string().optional(),
    assigneeIds: z.array(z.string()).optional(),
    // Convert draft
    itemId: z.string().optional(),
    owner: z.string().optional(),
    repo: z.string().optional(),
    // Search advanced
    query: z.string().optional(),
    first: z.number().optional(),
    after: z.string().optional(),
    // Sub-issues
    parentIssueNumber: z.number().optional(),
    subIssueNumber: z.number().optional(),
    replaceParent: z.boolean().optional(),
    afterIssueNumber: z.number().optional(),
  })
  .describe("Manage GitHub Issues — CRUD, comments, drafts, sub-issues, and search");

export type ManageIssuesArgs = z.infer<typeof manageIssuesSchema>;
