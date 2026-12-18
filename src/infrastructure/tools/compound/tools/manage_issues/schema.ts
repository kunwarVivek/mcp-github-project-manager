import { z } from "zod";
import { actionOutcomeSchema, listResultSchema } from "../../../../../domain/contract";
import { nextAction, pagingInput } from "../../shared/contract";
import { idempotencyKeySchema } from "../../shared/fragments";
import { type RepoScope, repoScopeArgs, repoScopeInput } from "../../shared/repo-scope";
import { defineAction, defineSpecTool } from "../../shared/spec";

const issueRef = z
  .string()
  .min(1)
  .describe("Issue number as a digit string (e.g. '42') or its node id (I_…)");
const issueNumber = z.number().int().positive().describe("Issue number, e.g. 42");
const projectId = z.string().min(1).describe("GitHub Project node id (PVT_…)");
const milestoneNodeId = z
  .string()
  .min(1)
  .describe("Milestone node id: the `id` returned by manage_milestones");
const logins = z.array(z.string().min(1)).describe("GitHub logins");

const viewOnly = pagingInput().view;

// ---------------------------------------------------------------- outputs

/** An issue as `list` shows it by default (`view: "summary"`). */
export const issueSummarySchema = z.object({
  id: z.string(),
  number: z.number().int(),
  title: z.string(),
  status: z.string(),
  labels: z.array(z.string()),
  assignees: z.array(z.string()),
  milestoneId: z.string().optional(),
  issueTypeName: z.string().optional(),
  url: z.string(),
  updatedAt: z.string(),
});

export const issueSchema = issueSummarySchema.extend({
  description: z.string(),
  createdAt: z.string(),
  issueTypeId: z.string().optional(),
  blockedBy: z.array(z.number().int()).optional(),
  blocking: z.array(z.number().int()).optional(),
  projectIds: z.array(z.string()).optional(),
});

const searchResultSummarySchema = z.object({
  number: z.number().int(),
  title: z.string(),
  state: z.string(),
  url: z.string(),
  repository: z.string(),
});
const searchResultSchema = searchResultSummarySchema.extend({
  id: z.string(),
  labels: z.array(z.string()),
  assignees: z.array(z.string()),
});

const commentSummarySchema = z.object({
  id: z.number().int(),
  user: z.string(),
  createdAt: z.string(),
  excerpt: z.string(),
});
const commentSchema = z.object({
  id: z.number().int(),
  body: z.string(),
  user: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const draftSchema = z.object({
  itemId: z.string(),
  draftIssueId: z.string(),
  title: z.string(),
  body: z.string(),
});
const draftUpdateSchema = z.object({
  draftIssueId: z.string(),
  title: z.string(),
  body: z.string(),
});
const convertedSchema = z.object({
  itemId: z.string(),
  issueId: z.string(),
  issueNumber: z.number().int(),
  title: z.string(),
  url: z.string(),
  repository: z.string(),
});

const subIssueSchema = z.object({
  id: z.string(),
  number: z.number().int(),
  title: z.string(),
  state: z.enum(["OPEN", "CLOSED"]),
  url: z.string(),
  position: z.number().int().optional(),
});
const subIssueSummarySchema = subIssueSchema.pick({ number: true, title: true, state: true });
const subIssueLinkSchema = z.object({
  issue: z.object({ id: z.string(), title: z.string() }),
  subIssue: subIssueSchema,
});
const reprioritizedSchema = z.object({ issue: z.object({ id: z.string(), title: z.string() }) });
const parentSchema = z.object({ parent: subIssueSchema.omit({ position: true }).nullable() });

const dependencySummarySchema = z.object({
  blockingIssueNumber: z.number().int(),
  title: z.string().optional(),
  state: z.string().optional(),
});
const dependencySchema = dependencySummarySchema.extend({
  issueId: z.string(),
  issueNumber: z.number().int(),
  blockingIssueId: z.string(),
});

const issueTypeSummarySchema = z.object({ name: z.string(), description: z.string().optional() });
const issueTypeSchema = issueTypeSummarySchema.extend({
  id: z.string().optional(),
  color: z.string().optional(),
  isEnabled: z.boolean().optional(),
});

const removedSchema = z.object({
  success: z.boolean(),
  message: z.string(),
  dryRun: z.boolean().optional(),
});
const blockerRemovedSchema = z.object({
  issueId: z.string(),
  blockingIssueId: z.string(),
  message: z.string(),
  dryRun: z.boolean().optional(),
});
const dryRunInput = z.boolean().default(false).describe("Preview only; change nothing");

// ---------------------------------------------------------------- actions: issues

const create = defineAction({
  name: "create",
  effect: "write",
  summary:
    "Create an issue and return it; an unknown `type` is refused before anything is written as ok:false UNKNOWN_ISSUE_TYPE with the available types (nextAction list_issue_types); if the type cannot be set once the issue exists the outcome is ok:false ISSUE_TYPE_NOT_SET with the created issue in data (do not retry the create); a label missing from the repository is not set and is ok:false LABEL_NOT_FOUND with one failure per label (create it with manage_labels.create)",
  input: z.strictObject({
    title: z.string().min(1),
    description: z.string().optional().describe("Issue body (markdown)"),
    milestoneId: milestoneNodeId.optional(),
    assignees: logins.optional(),
    labels: z
      .array(z.string().min(1))
      .optional()
      .describe("Label names; create missing ones first with manage_labels"),
    priority: z
      .enum(["high", "medium", "low"])
      .optional()
      .describe("Adds the label priority:<value>"),
    type: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Issue type: a native GitHub issue type of the repository's owner (name or IT_… id; see list_issue_types). An unknown type is refused (UNKNOWN_ISSUE_TYPE) with the available types; no label is written"
      ),
    ...repoScopeInput,
    idempotencyKey: idempotencyKeySchema,
  }),
  output: actionOutcomeSchema(issueSchema),
});

const list = defineAction({
  name: "list",
  effect: "read",
  summary:
    "List issues, one page at a time, filtered and ordered by GitHub (number, title, status, labels, assignees, milestone); milestone and assignee accept 'none' (has none) and '*' (has any)",
  input: z.strictObject({
    status: z.enum(["open", "closed", "all"]).default("open"),
    milestone: z
      .string()
      .min(1)
      .optional()
      .describe("Milestone number or node id; 'none' = issues without one, '*' = issues with any"),
    labels: z.array(z.string().min(1)).optional().describe("The issue must carry every label"),
    assignee: z
      .string()
      .min(1)
      .optional()
      .describe("Assignee login; 'none' = unassigned issues, '*' = assigned to anyone"),
    ...repoScopeInput,
    sort: z.enum(["created", "updated"]).default("created"),
    direction: z.enum(["asc", "desc"]).default("desc"),
    ...pagingInput({ defaultLimit: 30, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([issueSummarySchema, issueSchema])),
});

const get = defineAction({
  name: "get",
  effect: "read",
  summary: "Get one issue with its body, labels, assignees, milestone and native type/dependencies",
  input: z.strictObject({ issueId: issueRef, ...repoScopeInput }),
  output: issueSchema,
});

const update = defineAction({
  name: "update",
  effect: "write",
  summary:
    "Change an issue and return it; only the fields given change (labels and assignees REPLACE the current set, status closed closes it, milestoneId null removes the milestone); a label missing from the repository is not set and is ok:false LABEL_NOT_FOUND with one failure per label; an unknown `type` is refused before anything is written as ok:false UNKNOWN_ISSUE_TYPE with the available types (nextAction list_issue_types); no field given is ok:false NOTHING_TO_UPDATE",
  input: z.strictObject({
    issueId: issueRef,
    title: z.string().min(1).optional(),
    description: z.string().optional().describe("New issue body"),
    status: z.enum(["open", "closed"]).optional(),
    milestoneId: milestoneNodeId
      .nullable()
      .optional()
      .describe("Milestone node id; null removes the milestone"),
    assignees: logins.optional().describe("Logins that REPLACE the current assignees"),
    labels: z
      .array(z.string().min(1))
      .optional()
      .describe("Label names that REPLACE the current labels"),
    type: z
      .string()
      .min(1)
      .optional()
      .describe("Native issue type name or IT_… id (see list_issue_types)"),
    ...repoScopeInput,
  }),
  output: actionOutcomeSchema(issueSchema),
});

const searchAdvanced = defineAction({
  name: "search_advanced",
  effect: "read",
  summary:
    "Search issues with GitHub's query syntax (AND/OR, qualifiers such as is:open label:bug), one page at a time; the index lags writes by seconds to minutes and returns at most 1000 matches",
  input: z.strictObject({
    query: z
      .string()
      .min(1)
      .describe("GitHub issue search query, e.g. 'is:open label:bug repo:o/r'"),
    ...pagingInput({ defaultLimit: 20, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([searchResultSummarySchema, searchResultSchema])),
});

// ---------------------------------------------------------------- actions: comments

const createComment = defineAction({
  name: "create_comment",
  effect: "write",
  summary: "Add a comment to an issue and return it",
  input: z.strictObject({
    issueNumber,
    body: z.string().min(1).describe("Comment body (markdown)"),
    ...repoScopeInput,
    idempotencyKey: idempotencyKeySchema,
  }),
  output: actionOutcomeSchema(commentSchema),
});

const updateComment = defineAction({
  name: "update_comment",
  effect: "write",
  summary: "Replace the body of a comment and return it",
  input: z.strictObject({
    commentId: z
      .number()
      .int()
      .positive()
      .describe("Comment id, from create_comment or list_comments"),
    body: z.string().min(1),
    ...repoScopeInput,
  }),
  output: actionOutcomeSchema(commentSchema),
});

const deleteComment = defineAction({
  name: "delete_comment",
  effect: "destructive",
  summary: "Delete a comment permanently",
  input: z.strictObject({
    commentId: z
      .number()
      .int()
      .positive()
      .describe("Comment id, from create_comment or list_comments"),
    ...repoScopeInput,
    dryRun: dryRunInput,
  }),
  output: actionOutcomeSchema(removedSchema),
});

const listComments = defineAction({
  name: "list_comments",
  effect: "read",
  summary: "List an issue's comments oldest first, one page at a time (id, author, date, excerpt)",
  input: z.strictObject({
    issueNumber,
    ...repoScopeInput,
    ...pagingInput({ defaultLimit: 30, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([commentSummarySchema, commentSchema])),
});

// ---------------------------------------------------------------- actions: drafts

const createDraft = defineAction({
  name: "create_draft",
  effect: "write",
  summary:
    "Create a draft issue on a project board; data carries itemId (PVTI_…, for convert_draft / delete_draft) and draftIssueId (DI_…, for update_draft)",
  input: z.strictObject({
    projectId,
    title: z.string().min(1),
    body: z.string().optional(),
    assigneeIds: z.array(z.string().min(1)).optional().describe("User node ids (U_…)"),
    idempotencyKey: idempotencyKeySchema,
  }),
  output: actionOutcomeSchema(draftSchema),
});

const updateDraft = defineAction({
  name: "update_draft",
  effect: "write",
  summary: "Change a draft issue's title, body or assignees and return it",
  input: z.strictObject({
    draftIssueId: z
      .string()
      .min(1)
      .describe("Draft issue content id (DI_…), `draftIssueId` of create_draft"),
    title: z.string().min(1).optional(),
    body: z.string().optional(),
    assigneeIds: z.array(z.string().min(1)).optional().describe("User node ids (U_…)"),
  }),
  output: actionOutcomeSchema(draftUpdateSchema),
});

const deleteDraft = defineAction({
  name: "delete_draft",
  effect: "destructive",
  summary: "Delete a draft issue by removing its project item",
  input: z.strictObject({
    projectId,
    itemId: z.string().min(1).describe("Project item id (PVTI_…), `itemId` of create_draft"),
    dryRun: dryRunInput,
  }),
  output: actionOutcomeSchema(removedSchema),
});

const convertDraft = defineAction({
  name: "convert_draft",
  effect: "write",
  summary:
    "Turn a draft issue into a real issue of the repository (title and body are kept) and return the new issue",
  input: z.strictObject({
    itemId: z.string().min(1).describe("Project item id (PVTI_…) of the draft"),
    ...repoScopeInput,
  }),
  output: actionOutcomeSchema(convertedSchema),
});

// ---------------------------------------------------------------- actions: sub-issues

const addSubIssue = defineAction({
  name: "add_sub_issue",
  effect: "write",
  summary:
    "Make an existing issue a sub-issue of a parent (both by number); replaceParent moves one that already has a parent",
  input: z.strictObject({
    parentIssueNumber: issueNumber,
    subIssueNumber: issueNumber,
    replaceParent: z
      .boolean()
      .default(false)
      .describe("Move the sub-issue when it already has another parent"),
    ...repoScopeInput,
    idempotencyKey: idempotencyKeySchema,
  }),
  output: actionOutcomeSchema(subIssueLinkSchema),
});

const listSubIssues = defineAction({
  name: "list_sub_issues",
  effect: "read",
  summary: "List a parent issue's sub-issues in order, one page at a time (number, title, state)",
  input: z.strictObject({
    issueNumber,
    ...repoScopeInput,
    ...pagingInput({ defaultLimit: 30, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([subIssueSummarySchema, subIssueSchema])),
});

const getParentIssue = defineAction({
  name: "get_parent_issue",
  effect: "read",
  summary: "Get the parent of an issue; parent is null when it has none",
  input: z.strictObject({ issueNumber, ...repoScopeInput }),
  output: parentSchema,
});

const reprioritizeSubIssue = defineAction({
  name: "reprioritize_sub_issue",
  effect: "write",
  summary:
    "Move a sub-issue within its parent's list: after afterIssueNumber, or to the top when omitted",
  input: z.strictObject({
    parentIssueNumber: issueNumber,
    subIssueNumber: issueNumber,
    afterIssueNumber: issueNumber
      .optional()
      .describe("Place after this sibling; omit for first position"),
    ...repoScopeInput,
  }),
  output: actionOutcomeSchema(reprioritizedSchema),
});

const removeSubIssue = defineAction({
  name: "remove_sub_issue",
  effect: "destructive",
  summary: "Unlink a sub-issue from its parent (the issue itself stays)",
  input: z.strictObject({
    parentIssueNumber: issueNumber,
    subIssueNumber: issueNumber,
    ...repoScopeInput,
    dryRun: dryRunInput,
  }),
  output: actionOutcomeSchema(removedSchema),
});

// ---------------------------------------------------------------- actions: dependencies and types

const listDependencies = defineAction({
  name: "list_dependencies",
  effect: "read",
  summary:
    "List every blocking edge of an issue: blocked_by = the issues that block it, blocking = the issues it blocks (complete list of GitHub's native dependency edges)",
  input: z.strictObject({
    issueId: issueRef,
    dependencyDirection: z.enum(["blocked_by", "blocking"]).default("blocked_by"),
    ...repoScopeInput,
    view: viewOnly,
  }),
  output: listResultSchema(z.union([dependencySummarySchema, dependencySchema])),
});

const addBlocker = defineAction({
  name: "add_blocker",
  effect: "write",
  summary:
    "Record that an issue is blocked by another (native 'blocked by' edge) and return the edge; an edge that already exists is refused by GitHub",
  input: z.strictObject({
    issueId: issueRef.describe("The blocked issue: number or node id"),
    blockingIssueId: issueRef.describe("The issue that blocks it: number or node id"),
    ...repoScopeInput,
  }),
  output: actionOutcomeSchema(dependencySchema),
});

const removeBlocker = defineAction({
  name: "remove_blocker",
  effect: "destructive",
  summary: "Remove a 'blocked by' edge between two issues",
  input: z.strictObject({
    issueId: issueRef.describe("The blocked issue: number or node id"),
    blockingIssueId: issueRef.describe("The issue that blocks it: number or node id"),
    ...repoScopeInput,
    dryRun: dryRunInput,
  }),
  output: actionOutcomeSchema(blockerRemovedSchema),
});

const listIssueTypes = defineAction({
  name: "list_issue_types",
  effect: "read",
  summary:
    "List the native issue types of the repository's owner, user or organization (use a name as `type` in create / update)",
  input: z.strictObject({ ...repoScopeInput, view: viewOnly }),
  output: listResultSchema(z.union([issueTypeSummarySchema, issueTypeSchema])),
});

export const manageIssuesTool = defineSpecTool("manage_issues", [
  create,
  list,
  get,
  update,
  searchAdvanced,
  createComment,
  updateComment,
  deleteComment,
  listComments,
  createDraft,
  updateDraft,
  deleteDraft,
  convertDraft,
  addSubIssue,
  listSubIssues,
  getParentIssue,
  reprioritizeSubIssue,
  removeSubIssue,
  listDependencies,
  addBlocker,
  removeBlocker,
  listIssueTypes,
] as const);

export const manageIssuesSchema = manageIssuesTool.schema;

export type ManageIssuesArgs = z.infer<typeof manageIssuesSchema>;

/** The recommended read after an issue changed: the issue itself. */
export function getIssueNextAction(issueId: string, reason: string, scope: RepoScope = {}) {
  return nextAction(manageIssuesTool, { action: "get", issueId, ...repoScopeArgs(scope) }, reason);
}
