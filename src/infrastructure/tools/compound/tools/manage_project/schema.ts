import { z } from "zod";
import { projectCollaboratorSchema } from "../../../schemas/project-role-schemas";
import { cursorSchema, idempotencyKeySchema } from "../../shared/fragments";

export const manageProjectSchema = z
  .object({
    action: z
      .enum([
        "create",
        "list",
        "get",
        "update",
        "delete",
        "get_readme",
        "update_readme",
        "create_field",
        "list_fields",
        "update_field",
        "create_view",
        "list_views",
        "update_view",
        "delete_view",
        "add_item",
        "remove_item",
        "list_items",
        "archive_item",
        "unarchive_item",
        "set_field_value",
        "get_field_value",
        "clear_field_value",
        "close",
        "reopen",
        "mark_as_template",
        "unmark_as_template",
        "copy_from_template",
        "list_templates",
        "link_to_repo",
        "unlink_from_repo",
        "link_to_team",
        "unlink_from_team",
        "list_linked_repos",
        "list_linked_teams",
        "update_item_position",
        "filter_items",
        "setup_agent_fields",
        "set_collaborators",
      ])
      .describe("The project operation to perform"),
    idempotencyKey: idempotencyKeySchema,
    cursor: cursorSchema,
    closed: z.boolean().optional().describe("update: true closes the project, false reopens it"),
    // Common
    projectId: z.string().optional(),
    // Create / Update
    title: z.string().optional(),
    shortDescription: z.string().optional(),
    description: z.string().optional(),
    owner: z.string().optional(),
    visibility: z.enum(["private", "public"]).optional(),
    // List
    status: z.string().optional(),
    limit: z.number().optional(),
    // Readme
    readme: z.string().optional(),
    // Fields
    fieldId: z.string().optional(),
    name: z.string().optional(),
    type: z
      .enum(["text", "number", "date", "single_select", "multi_select", "iteration"])
      .describe(
        "Type of the field to create — exactly the types GitHub's ProjectV2CustomFieldType accepts"
      )
      .optional(),
    options: z
      .array(
        z.object({
          id: z.string().optional(),
          name: z.string(),
          description: z.string().optional(),
          color: z.string().optional(),
        })
      )
      .optional(),
    required: z.boolean().optional(),
    // Views
    viewId: z.string().optional(),
    layout: z
      .enum(["board", "table", "roadmap"])
      .describe("Layout of the view — exactly the layouts GitHub's ProjectV2ViewLayout accepts")
      .optional(),
    // Items
    itemId: z.string().optional(),
    contentId: z.string().optional(),
    contentType: z.enum(["issue", "pull_request"]).optional(),
    // Field values
    value: z.unknown().optional(),
    // Templates
    targetOwner: z.string().optional(),
    includeDraftIssues: z.boolean().optional(),
    // List templates
    org: z.string().optional(),
    first: z.number().optional(),
    after: z.string().optional(),
    // Linking
    repo: z.string().optional(),
    teamSlug: z.string().optional(),
    // Collaborators (project access)
    collaborators: z
      .array(projectCollaboratorSchema)
      .optional()
      .describe("The collaborators to grant a role to, one entry per user or team"),
    // Position
    afterId: z.string().optional(),
    // Filter items
    filter: z
      .object({
        status: z.string().optional(),
        labels: z.array(z.string()).optional(),
        assignee: z.string().optional(),
        type: z.enum(["Issue", "PullRequest", "DraftIssue"]).optional(),
      })
      .optional(),
  })
  .describe("Manage GitHub Projects v2 — all project operations");

export type ManageProjectArgs = z.infer<typeof manageProjectSchema>;
