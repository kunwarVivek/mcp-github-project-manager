import { z } from "zod";
import { actionOutcomeSchema, listResultSchema } from "../../../../../domain/contract";
import { nextAction, pagingInput } from "../../shared/contract";
import { idempotencyKeySchema } from "../../shared/fragments";
import { type RepoScope, repoScopeArgs, repoScopeInput } from "../../shared/repo-scope";
import { defineAction, defineSpecTool } from "../../shared/spec";

const projectId = z
  .string()
  .min(1)
  .describe("Project node ID (PVT_…) whose iteration field holds the sprints");
const sprintId = z.string().min(1).describe("Sprint (iteration) ID, from `list`");
const fieldName = z
  .string()
  .min(1)
  .optional()
  .describe("Name of the iteration field; omit when the project has one");

/** An issue as the sprint actions name it: its number, as a digit string. */
const issueNumber = z
  .string()
  .regex(/^\d+$/, "must be an issue number as a digit string such as '42'");
const issueNumbers = z
  .array(issueNumber)
  .min(1)
  .max(200)
  .describe("Issue numbers as digit strings, e.g. ['42', '57'] (1-200)");

const capacity = z
  .number()
  .positive()
  .optional()
  .describe(
    "Capacity the sprint is judged against, in points (items when nothing is estimated); default: the average completed in the last finished sprints, none yet means no judgement"
  );

const isoDate = (what: string) =>
  z
    .string()
    .refine((v) => !Number.isNaN(Date.parse(v)), "must be an ISO date such as 2026-01-15")
    .describe(what);

// ---------------------------------------------------------------- outputs

/** A sprint as `list` shows it by default (`view: "summary"`). */
export const sprintSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  status: z.string(),
  issueCount: z.number().int().nonnegative(),
});

export const sprintSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().describe("The sprint's goal, read back from its project status update"),
  startDate: z.string(),
  endDate: z.string(),
  status: z.string(),
  issues: z.array(z.string()),
  projectId: z.string().optional(),
  goalFailure: z
    .string()
    .optional()
    .describe("Why the sprint's goal (`description`) could not be read; absent when it was"),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const sprintItemSummarySchema = z.object({
  issueNumber: z.number().int(),
  state: z.string(),
});
const sprintItemSchema = sprintItemSummarySchema.extend({
  itemId: z.string(),
  issueId: z.string(),
});

const sprintMetricsSchema = z.object({
  id: z.string(),
  title: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  totalIssues: z.number(),
  completedIssues: z.number(),
  remainingIssues: z.number(),
  completionPercentage: z.number(),
  status: z.string(),
  daysRemaining: z.number().optional(),
  isActive: z.boolean(),
  issues: z.array(z.unknown()).optional(),
});

const iterationRecordSchema = z.object({
  id: z.string(),
  title: z.string(),
  startDate: z.string(),
  duration: z.number(),
});

const iterationConfigSchema = z.object({
  fieldId: z.string(),
  fieldName: z.string(),
  duration: z.number(),
  startDay: z.number(),
  iterations: z.array(iterationRecordSchema),
  completedIterations: z.array(iterationRecordSchema),
});

const iterationSchema = z.object({
  id: z.string(),
  title: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  duration: z.number(),
});

const deletionSchema = z.object({
  deleted: z.boolean(),
  dryRun: z.boolean(),
  sprintId: z.string(),
  title: z.string(),
  assignedItems: z.number().int().nonnegative(),
  openItems: z.number().int().nonnegative(),
  message: z.string(),
});

const batchDataSchema = z.object({ succeeded: z.array(z.string()) });

// ---------------------------------------------------------------- actions

const create = defineAction({
  name: "create",
  effect: "write",
  summary:
    "Create a sprint (iteration) in the project, optionally assigning issues; a failed assignment makes the outcome ok:false PARTIAL_FAILURE with one failure per issue",
  input: z.strictObject({
    projectId,
    title: z.string().min(1).describe("Sprint title"),
    description: z
      .string()
      .optional()
      .describe(
        "The sprint's goal: stored as a project status update dated to the sprint and read back by get_current"
      ),
    startDate: isoDate("First day of the sprint"),
    endDate: isoDate("Last day of the sprint"),
    issueIds: issueNumbers.optional().describe("Issues of the repository named by owner/repo"),
    ...repoScopeInput,
    idempotencyKey: idempotencyKeySchema,
  }),
  output: actionOutcomeSchema(sprintSchema),
});

const list = defineAction({
  name: "list",
  effect: "read",
  summary: "List the project's sprints, one page at a time (id, title, dates, status, issue count)",
  input: z.strictObject({
    projectId,
    status: z
      .enum(["planned", "active", "completed", "all"])
      .default("all")
      .describe("Only sprints in this state"),
    ...pagingInput({ defaultLimit: 30, maxLimit: 100 }),
    ...repoScopeInput,
  }),
  output: listResultSchema(z.union([sprintSummarySchema, sprintSchema])),
});

const getCurrent = defineAction({
  name: "get_current",
  effect: "read",
  summary:
    "Get the sprint running today; none running is ok:false NO_ACTIVE_SPRINT with the planned sprints to start",
  input: z.strictObject({
    projectId,
    includeIssues: z
      .boolean()
      .default(false)
      .describe("Also resolve the full issue of every assigned item (one request per issue)"),
    ...repoScopeInput,
  }),
  output: actionOutcomeSchema(
    sprintSchema.extend({ issueDetails: z.array(z.unknown()).optional() })
  ),
});

const update = defineAction({
  name: "update",
  effect: "write",
  summary:
    "Change a sprint's title, goal (`description`), dates or status and return it; the goal is stored as a project status update dated to the sprint, and one that cannot be saved is ok:false GOAL_NOT_SAVED; issue membership is changed with add_issues / remove_issues",
  input: z.strictObject({
    projectId,
    sprintId,
    title: z.string().min(1).optional(),
    description: z
      .string()
      .optional()
      .describe(
        "The sprint's goal; an empty string clears it. Read back as `description` by get_current"
      ),
    startDate: isoDate("New first day").optional(),
    endDate: isoDate("New last day").optional(),
    status: z.enum(["planned", "active", "completed"]).optional(),
    ...repoScopeInput,
  }),
  output: actionOutcomeSchema(sprintSchema),
});

const addIssues = defineAction({
  name: "add_issues",
  effect: "write",
  summary:
    "Assign issues to a sprint (adding them to the project when needed); ok:false PARTIAL_FAILURE lists every issue that could not be assigned; a sprint left past its capacity still succeeds, with an overcommit state.caveats, state.load and calls to inspect or thin the sprint",
  input: z.strictObject({
    projectId,
    sprintId,
    issueIds: issueNumbers,
    capacity,
    ...repoScopeInput,
  }),
  output: actionOutcomeSchema(batchDataSchema),
});

const removeIssues = defineAction({
  name: "remove_issues",
  effect: "write",
  summary:
    "Take issues out of a sprint (they stay in the project); ok:false PARTIAL_FAILURE lists every issue that could not be removed",
  input: z.strictObject({ projectId, sprintId, issueIds: issueNumbers, ...repoScopeInput }),
  output: actionOutcomeSchema(batchDataSchema),
});

const getMetrics = defineAction({
  name: "get_metrics",
  effect: "read",
  summary:
    "Report a sprint's progress: issues total / completed / remaining, completion percentage, days remaining",
  input: z.strictObject({
    projectId,
    sprintId,
    includeIssues: z
      .boolean()
      .default(false)
      .describe("Also resolve the full issue of every assigned item (one request per issue)"),
    ...repoScopeInput,
  }),
  output: sprintMetricsSchema,
});

const plan = defineAction({
  name: "plan",
  effect: "write",
  summary:
    "Create a planned sprint from a goal-bearing definition and assign issues in one step; failed assignments make the outcome ok:false PARTIAL_FAILURE",
  input: z.strictObject({
    projectId,
    sprint: z.strictObject({
      title: z.string().min(1),
      startDate: isoDate("First day of the sprint"),
      endDate: isoDate("Last day of the sprint"),
      goals: z.array(z.string()).describe("Sprint goals; joined into the description by default"),
    }),
    description: z.string().optional().describe("Overrides the description built from the goals"),
    issueIds: issueNumbers.optional(),
    ...repoScopeInput,
  }),
  output: actionOutcomeSchema(sprintSchema),
});

const del = defineAction({
  name: "delete",
  effect: "destructive",
  summary:
    "Delete a sprint from the project and clear it from every assigned item (irreversible); dryRun previews, otherwise confirm: true is required",
  input: z.strictObject({
    projectId,
    sprintId,
    dryRun: z
      .boolean()
      .optional()
      .describe("Preview what would be removed (items that lose the sprint) without deleting"),
    confirm: z
      .boolean()
      .optional()
      .describe("Must be true to delete; the sprint's iteration is removed and cannot be restored"),
    ...repoScopeInput,
  }),
  output: actionOutcomeSchema(deletionSchema),
});

const listItems = defineAction({
  name: "list_items",
  effect: "read",
  summary: "List the issues assigned to a sprint, one page at a time (issue number, state)",
  input: z.strictObject({
    projectId,
    sprintId,
    ...pagingInput({ defaultLimit: 50, maxLimit: 100 }),
    ...repoScopeInput,
  }),
  output: listResultSchema(z.union([sprintItemSummarySchema, sprintItemSchema])),
});

const getConfig = defineAction({
  name: "get_config",
  effect: "read",
  summary:
    "Read the project's iteration field: its id, default duration, start day and every iteration",
  input: z.strictObject({ projectId, fieldName }),
  output: iterationConfigSchema,
});

const findByDate = defineAction({
  name: "find_by_date",
  effect: "read",
  summary: "Find the iteration that contains a date; none is ok:false NO_ITERATION_FOR_DATE",
  input: z.strictObject({
    projectId,
    date: isoDate("The date to look up, e.g. 2026-01-15"),
    fieldName,
  }),
  output: actionOutcomeSchema(iterationSchema),
});

const assignItems = defineAction({
  name: "assign_items",
  effect: "write",
  summary:
    "Set the iteration of project items by project item ID (PVTI_…); ok:false PARTIAL_FAILURE lists every item that could not be assigned; a sprint left past its capacity still succeeds, with an overcommit state.caveats and state.load",
  input: z.strictObject({
    projectId,
    sprintId,
    itemIds: z
      .array(z.string().min(1))
      .min(1)
      .max(200)
      .describe("Project item node IDs (PVTI_…), 1-200; use add_issues to assign by issue number"),
    capacity,
    fieldName,
  }),
  output: actionOutcomeSchema(batchDataSchema),
});

export const manageSprintsTool = defineSpecTool("manage_sprints", [
  create,
  list,
  getCurrent,
  update,
  addIssues,
  removeIssues,
  getMetrics,
  plan,
  del,
  listItems,
  getConfig,
  findByDate,
  assignItems,
] as const);

export const manageSprintsSchema = manageSprintsTool.schema;

export type ManageSprintsArgs = z.infer<typeof manageSprintsSchema>;

/** The recommended `get_metrics` call for a sprint, used by the actions that change one. */
export const sprintMetricsNextAction = (
  project: string,
  sprint: string,
  reason: string,
  scope: RepoScope = {}
) =>
  nextAction(
    manageSprintsTool,
    { action: "get_metrics", projectId: project, sprintId: sprint, ...repoScopeArgs(scope) },
    reason
  );
