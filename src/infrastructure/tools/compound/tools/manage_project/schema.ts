import { z } from "zod";
import { actionOutcomeSchema, listResultSchema } from "../../../../../domain/contract";
import { projectCollaboratorSchema } from "../../../schemas/project-role-schemas";
import { nextAction, pagingInput } from "../../shared/contract";
import { idempotencyKeySchema } from "../../shared/fragments";
import { repoScopeInput } from "../../shared/repo-scope";
import { defineAction, defineSpecTool } from "../../shared/spec";

const projectId = z.string().min(1).describe("GitHub Project node id (PVT_…), from create / list");
const itemId = z.string().min(1).describe("Project item id (PVTI_…), from add_item / list_items");
const fieldId = z
  .string()
  .min(1)
  .describe("Project field node id (PVTF_… / PVTSSF_…), from list_fields");
const viewId = z.string().min(1).describe("Project view node id (PVTV_…), from list_views");
const org = z
  .string()
  .min(1)
  .optional()
  .describe("Organization login (defaults to the configured GITHUB_OWNER)");
const viewOnly = pagingInput().view;

const fieldType = z
  .enum(["text", "number", "date", "single_select", "multi_select", "iteration"])
  .describe("Field type: exactly the types GitHub's ProjectV2CustomFieldType accepts");
const layout = z
  .enum(["board", "table", "roadmap"])
  .describe("View layout: exactly the layouts GitHub's ProjectV2ViewLayout accepts");

// ---------------------------------------------------------------- outputs

const fieldSummarySchema = z.object({ id: z.string(), name: z.string(), type: z.string() });
const fieldSchema = fieldSummarySchema.extend({
  options: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        color: z.string().optional(),
        description: z.string().optional(),
      })
    )
    .optional(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  defaultValue: z.unknown().optional(),
  validation: z.record(z.string(), z.unknown()).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

const viewSummarySchema = z.object({ id: z.string(), name: z.string(), layout: z.string() });
const viewSchema = viewSummarySchema.extend({
  fields: z.array(fieldSchema).optional(),
  sortBy: z.array(z.object({ field: z.string(), direction: z.enum(["ASC", "DESC"]) })).optional(),
  filter: z.string().nullable().optional(),
  groupByFields: z.array(z.string()).optional(),
  visibleFields: z.array(z.string()).optional(),
  filters: z
    .array(z.object({ field: z.string(), operator: z.string(), value: z.unknown() }))
    .optional(),
  settings: z.record(z.string(), z.unknown()).optional(),
});

/** A project as `list` shows it by default (`view: "summary"`). */
export const projectSummarySchema = z.object({
  id: z.string(),
  number: z.number().int(),
  title: z.string(),
  status: z.string().optional(),
  url: z.string(),
});
export const projectSchema = projectSummarySchema.extend({
  type: z.string().optional(),
  description: z.string(),
  owner: z.string(),
  closed: z.boolean(),
  visibility: z.string().optional(),
  fields: z.array(fieldSchema).optional(),
  views: z.array(viewSchema).optional(),
  version: z.number().int().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const itemSummarySchema = z.object({
  id: z.string(),
  contentId: z.string(),
  contentType: z.string(),
  title: z.string().optional(),
  fields: z.record(z.string(), z.unknown()).optional(),
});
const itemSchema = itemSummarySchema.extend({
  projectId: z.string(),
  fieldValues: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const filteredItemSummarySchema = z.object({
  id: z.string(),
  type: z.string(),
  contentId: z.string().nullable(),
  title: z.string(),
  state: z.string().nullable(),
});
const filteredItemSchema = filteredItemSummarySchema.extend({
  labels: z.array(z.string()),
  fieldValues: z.record(z.string(), z.string().nullable()),
});

const templateSummarySchema = z.object({
  id: z.string(),
  number: z.number().int(),
  title: z.string(),
  url: z.string(),
});
const templateSchema = templateSummarySchema.extend({
  shortDescription: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const linkedRepoSummarySchema = z.object({ nameWithOwner: z.string(), url: z.string() });
const linkedRepoSchema = linkedRepoSummarySchema.extend({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
});
const linkedTeamSummarySchema = z.object({ slug: z.string(), name: z.string() });
const linkedTeamSchema = linkedTeamSummarySchema.extend({
  id: z.string(),
  description: z.string().nullable(),
});

const deletionSchema = z.object({
  success: z.boolean(),
  dryRun: z.boolean(),
  message: z.string(),
  itemCount: z.number().int().nonnegative().optional(),
});
const doneSchema = z.object({
  success: z.boolean(),
  message: z.string(),
  dryRun: z.boolean().optional(),
});
const dryRunInput = z.boolean().default(false).describe("Preview only; change nothing");
const templateFlagSchema = z.object({
  id: z.string(),
  title: z.string(),
  isTemplate: z.boolean(),
  url: z.string(),
});
const copiedSchema = z.object({
  id: z.string(),
  title: z.string(),
  number: z.number().int(),
  url: z.string(),
  createdAt: z.string(),
});
const fieldValueSchema = z.object({
  fieldId: z.string(),
  fieldName: z.string(),
  value: z.unknown(),
  type: z.string(),
});
const positionSchema = z.object({ success: z.boolean(), itemId: z.string(), position: z.string() });
const collaboratorsSchema = z.object({ collaborators: z.array(z.unknown()) });

// ---------------------------------------------------------------- actions: projects

const create = defineAction({
  name: "create",
  effect: "write",
  summary:
    "Create a project (private by default) for the owner, linked to the configured repository when it belongs to the same owner, and return it",
  input: z.strictObject({
    title: z.string().min(1),
    description: z.string().optional().describe("Short description"),
    owner: z
      .string()
      .min(1)
      .optional()
      .describe("User or organization login; defaults to GITHUB_OWNER"),
    visibility: z.enum(["private", "public"]).default("private"),
  }),
  output: actionOutcomeSchema(projectSchema),
});

const list = defineAction({
  name: "list",
  effect: "read",
  summary:
    "List the repository's projects, newest first, one page at a time (id, number, title, status, url); status is applied while the page is filled",
  input: z.strictObject({
    status: z.enum(["active", "closed", "all"]).default("active"),
    ...pagingInput({ defaultLimit: 30, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([projectSummarySchema, projectSchema])),
});

const get = defineAction({
  name: "get",
  effect: "read",
  summary: "Get one project: title, description, status, url, dates",
  input: z.strictObject({ projectId }),
  output: projectSchema,
});

const update = defineAction({
  name: "update",
  effect: "write",
  summary:
    "Change a project's title, description or visibility and return it (close / reopen change its state); no field given is ok:false NOTHING_TO_UPDATE",
  input: z.strictObject({
    projectId,
    title: z.string().min(1).optional(),
    description: z.string().optional().describe("New short description"),
    visibility: z.enum(["private", "public"]).optional(),
  }),
  output: actionOutcomeSchema(projectSchema),
});

const remove = defineAction({
  name: "delete",
  effect: "destructive",
  summary:
    "Delete a project and all its items irreversibly; with dryRun:true nothing is deleted and the answer says how many items it holds",
  input: z.strictObject({
    projectId,
    dryRun: z.boolean().default(false).describe("Preview only: report what would be deleted"),
  }),
  output: actionOutcomeSchema(deletionSchema),
});

const close = defineAction({
  name: "close",
  effect: "write",
  summary: "Close a project (hidden from the active list, kept for reference) and return it",
  input: z.strictObject({ projectId }),
  output: actionOutcomeSchema(projectSchema),
});

const reopen = defineAction({
  name: "reopen",
  effect: "write",
  summary: "Reopen a closed project and return it",
  input: z.strictObject({ projectId }),
  output: actionOutcomeSchema(projectSchema),
});

// ---------------------------------------------------------------- actions: readme, fields, views

const getReadme = defineAction({
  name: "get_readme",
  effect: "read",
  summary: "Get a project's README (markdown)",
  input: z.strictObject({ projectId }),
  output: z.object({ readme: z.string() }),
});

const updateReadme = defineAction({
  name: "update_readme",
  effect: "write",
  summary: "Replace a project's README",
  input: z.strictObject({ projectId, readme: z.string().describe("New README (markdown)") }),
  output: actionOutcomeSchema(doneSchema),
});

const createField = defineAction({
  name: "create_field",
  effect: "write",
  summary:
    "Add a custom field to a project and return it (single_select / multi_select need options); a name already in use is refused by GitHub — list_fields first",
  input: z.strictObject({
    projectId,
    name: z.string().min(1),
    type: fieldType,
    options: z
      .array(
        z.strictObject({
          name: z.string().min(1),
          description: z.string().optional(),
          color: z.string().optional().describe("GitHub option color, e.g. GREEN"),
        })
      )
      .optional()
      .describe("Options of a single_select / multi_select field"),
    idempotencyKey: idempotencyKeySchema,
  }),
  output: actionOutcomeSchema(fieldSchema),
});

const listFields = defineAction({
  name: "list_fields",
  effect: "read",
  summary:
    "List every field of a project (id, name, type; options with view detail); the list is complete",
  input: z.strictObject({ projectId, view: viewOnly }),
  output: listResultSchema(z.union([fieldSummarySchema, fieldSchema])),
});

const updateField = defineAction({
  name: "update_field",
  effect: "write",
  summary:
    "Rename a field and/or replace the options of a single_select field (options REPLACE the current list) and return it",
  input: z.strictObject({
    projectId,
    fieldId,
    name: z.string().min(1).optional(),
    options: z
      .array(z.strictObject({ name: z.string().min(1), color: z.string().optional() }))
      .optional()
      .describe("The complete new option list"),
  }),
  output: actionOutcomeSchema(fieldSchema),
});

const createView = defineAction({
  name: "create_view",
  effect: "write",
  summary:
    "Create a view in a project (layout board, table or roadmap; table when omitted) and return it; GitHub's API cannot set the view's filter or sorting",
  input: z.strictObject({ projectId, name: z.string().min(1), layout: layout.optional() }),
  output: actionOutcomeSchema(viewSchema),
});

const listViews = defineAction({
  name: "list_views",
  effect: "read",
  summary:
    "List a project's views (id, name, layout; filter and grouping with view detail), optionally narrowed by name or id; the list is complete",
  input: z.strictObject({
    projectId,
    name: z.string().min(1).optional().describe("Only the view with this name"),
    viewId: viewId.optional(),
    view: viewOnly,
  }),
  output: listResultSchema(z.union([viewSummarySchema, viewSchema])),
});

const updateView = defineAction({
  name: "update_view",
  effect: "write",
  summary: "Rename a view and/or change its layout and return it",
  input: z.strictObject({
    projectId,
    viewId,
    name: z.string().min(1).optional(),
    layout: layout.optional(),
  }),
  output: actionOutcomeSchema(viewSchema),
});

const deleteView = defineAction({
  name: "delete_view",
  effect: "destructive",
  summary: "Delete a view from a project (items are not affected)",
  input: z.strictObject({ projectId, viewId, dryRun: dryRunInput }),
  output: actionOutcomeSchema(doneSchema),
});

// ---------------------------------------------------------------- actions: items

const addItem = defineAction({
  name: "add_item",
  effect: "write",
  summary:
    "Add an existing issue or pull request to a project and return the item (it can take a few seconds to show up in list_items)",
  input: z.strictObject({
    projectId,
    contentId: z.string().min(1).describe("Node id (I_… / PR_…) of the issue or pull request"),
    contentType: z.enum(["issue", "pull_request"]),
  }),
  output: actionOutcomeSchema(itemSchema),
});

const removeItem = defineAction({
  name: "remove_item",
  effect: "destructive",
  summary: "Remove an item from a project (the issue or pull request itself stays)",
  input: z.strictObject({ projectId, itemId, dryRun: dryRunInput }),
  output: actionOutcomeSchema(doneSchema),
});

const listItems = defineAction({
  name: "list_items",
  effect: "read",
  summary:
    "List a project's items with their field values, one page at a time (id, title, content type, fields by name)",
  input: z.strictObject({ projectId, ...pagingInput({ defaultLimit: 50, maxLimit: 100 }) }),
  output: listResultSchema(z.union([itemSummarySchema, itemSchema])),
});

const filterItems = defineAction({
  name: "filter_items",
  effect: "read",
  summary:
    "List a project's items that match status / labels / assignee / type, one page at a time; GitHub cannot filter server-side, so the filter runs on each fetched page and a page may hold fewer than `limit` items while hasMore is true",
  input: z.strictObject({
    projectId,
    filter: z
      .strictObject({
        status: z.string().min(1).optional().describe("Value of the single-select Status field"),
        labels: z
          .array(z.string().min(1))
          .optional()
          .describe("The item has at least one of these labels"),
        assignee: z.string().min(1).optional().describe("Assignee login"),
        type: z.enum(["Issue", "PullRequest", "DraftIssue"]).optional(),
      })
      .describe("All given criteria must match"),
    ...pagingInput({ defaultLimit: 50, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([filteredItemSummarySchema, filteredItemSchema])),
});

const archiveItem = defineAction({
  name: "archive_item",
  effect: "write",
  summary: "Archive a project item (hidden, recoverable with unarchive_item)",
  input: z.strictObject({ projectId, itemId }),
  output: actionOutcomeSchema(doneSchema),
});

const unarchiveItem = defineAction({
  name: "unarchive_item",
  effect: "write",
  summary: "Restore an archived project item",
  input: z.strictObject({ projectId, itemId }),
  output: actionOutcomeSchema(doneSchema),
});

const updateItemPosition = defineAction({
  name: "update_item_position",
  effect: "write",
  summary: "Move an item within a project: after afterId, or to the first position when omitted",
  input: z.strictObject({
    projectId,
    itemId,
    afterId: z
      .string()
      .min(1)
      .optional()
      .describe("Item id (PVTI_…) to place it after; omit for first"),
  }),
  output: actionOutcomeSchema(positionSchema),
});

// ---------------------------------------------------------------- actions: field values

const setFieldValue = defineAction({
  name: "set_field_value",
  effect: "write",
  summary:
    "Set one field of an item: text/date as a string, number as a number, single_select as the option name or id, multi_select as an array of names or ids, iteration as {iterationId}",
  input: z.strictObject({
    projectId,
    itemId,
    fieldId,
    value: z
      .union([z.string(), z.number(), z.array(z.string()), z.record(z.string(), z.string())])
      .describe("The value, shaped by the field type"),
  }),
  output: actionOutcomeSchema(doneSchema),
});

const getFieldValue = defineAction({
  name: "get_field_value",
  effect: "read",
  summary: "Get one field's value of an item (value is null when unset)",
  input: z.strictObject({ projectId, itemId, fieldId }),
  output: fieldValueSchema,
});

const clearFieldValue = defineAction({
  name: "clear_field_value",
  effect: "write",
  summary: "Clear one field's value of an item",
  input: z.strictObject({ projectId, itemId, fieldId }),
  output: actionOutcomeSchema(doneSchema),
});

// ---------------------------------------------------------------- actions: templates

const markAsTemplate = defineAction({
  name: "mark_as_template",
  effect: "write",
  summary: "Flag an organization project as a template (user-owned projects cannot be templates)",
  input: z.strictObject({ projectId }),
  output: actionOutcomeSchema(templateFlagSchema),
});

const unmarkAsTemplate = defineAction({
  name: "unmark_as_template",
  effect: "write",
  summary: "Remove the template flag of an organization project",
  input: z.strictObject({ projectId }),
  output: actionOutcomeSchema(templateFlagSchema),
});

const copyFromTemplate = defineAction({
  name: "copy_from_template",
  effect: "write",
  summary: "Create a new project for an organization as a copy of a template project and return it",
  projectDefault: false,
  input: z.strictObject({
    projectId: projectId.describe("The template project's node id"),
    targetOwner: z.string().min(1).describe("Organization login that will own the copy"),
    title: z.string().min(1).describe("Title of the new project"),
    includeDraftIssues: z.boolean().default(false).describe("Copy the template's draft issues too"),
  }),
  output: actionOutcomeSchema(copiedSchema),
});

const listTemplates = defineAction({
  name: "list_templates",
  effect: "read",
  summary:
    "List an organization's template projects, one page at a time; GitHub lists all projects and templates are picked out of each page, so a page may hold fewer than `limit` while hasMore is true",
  input: z.strictObject({ org, ...pagingInput({ defaultLimit: 20, maxLimit: 100 }) }),
  output: listResultSchema(z.union([templateSummarySchema, templateSchema])),
});

// ---------------------------------------------------------------- actions: linking

const linkToRepo = defineAction({
  name: "link_to_repo",
  effect: "write",
  summary:
    "Link a project to a repository (the configured one unless owner/repo are given) and return the repository",
  input: z.strictObject({ projectId, ...repoScopeInput }),
  output: actionOutcomeSchema(linkedRepoSchema),
});

const unlinkFromRepo = defineAction({
  name: "unlink_from_repo",
  effect: "destructive",
  summary:
    "Unlink a project from a repository; sprints, issue listing and task checkout find projects through this link",
  input: z.strictObject({ projectId, ...repoScopeInput, dryRun: dryRunInput }),
  output: actionOutcomeSchema(doneSchema),
});

const linkToTeam = defineAction({
  name: "link_to_team",
  effect: "write",
  summary: "Link a project to an organization team and return the team",
  input: z.strictObject({ projectId, org, teamSlug: z.string().min(1) }),
  output: actionOutcomeSchema(linkedTeamSchema),
});

const unlinkFromTeam = defineAction({
  name: "unlink_from_team",
  effect: "destructive",
  summary: "Unlink a project from an organization team",
  input: z.strictObject({ projectId, org, teamSlug: z.string().min(1), dryRun: dryRunInput }),
  output: actionOutcomeSchema(doneSchema),
});

const listLinkedRepos = defineAction({
  name: "list_linked_repos",
  effect: "read",
  summary: "List the repositories a project is linked to, one page at a time",
  input: z.strictObject({ projectId, ...pagingInput({ defaultLimit: 30, maxLimit: 100 }) }),
  output: listResultSchema(z.union([linkedRepoSummarySchema, linkedRepoSchema])),
});

const listLinkedTeams = defineAction({
  name: "list_linked_teams",
  effect: "read",
  summary: "List the teams a project is linked to, one page at a time (organization projects only)",
  input: z.strictObject({ projectId, ...pagingInput({ defaultLimit: 30, maxLimit: 100 }) }),
  output: listResultSchema(z.union([linkedTeamSummarySchema, linkedTeamSchema])),
});

// ---------------------------------------------------------------- actions: access

const setCollaborators = defineAction({
  name: "set_collaborators",
  effect: "write",
  summary:
    "Grant project roles (ADMIN, WRITER, READER or NONE to revoke) to users and teams; GitHub has no read path for roles, so the answer lists what was granted",
  input: z.strictObject({
    projectId,
    org: org.describe("Organization that owns the teams (defaults to GITHUB_OWNER)"),
    collaborators: z
      .array(projectCollaboratorSchema)
      .min(1)
      .describe("One entry per user (userLogin) or team (teamSlug) with its role"),
  }),
  output: actionOutcomeSchema(collaboratorsSchema),
});

export const manageProjectTool = defineSpecTool("manage_project", [
  create,
  list,
  get,
  update,
  remove,
  close,
  reopen,
  getReadme,
  updateReadme,
  createField,
  listFields,
  updateField,
  createView,
  listViews,
  updateView,
  deleteView,
  addItem,
  removeItem,
  listItems,
  filterItems,
  archiveItem,
  unarchiveItem,
  updateItemPosition,
  setFieldValue,
  getFieldValue,
  clearFieldValue,
  markAsTemplate,
  unmarkAsTemplate,
  copyFromTemplate,
  listTemplates,
  linkToRepo,
  unlinkFromRepo,
  linkToTeam,
  unlinkFromTeam,
  listLinkedRepos,
  listLinkedTeams,
  setCollaborators,
] as const);

export const manageProjectSchema = manageProjectTool.schema;

export type ManageProjectArgs = z.infer<typeof manageProjectSchema>;

/** The recommended read after a project changed: the project itself. */
export function getProjectNextAction(id: string, reason: string) {
  return nextAction(manageProjectTool, { action: "get", projectId: id }, reason);
}
