import { z } from "zod";
import { actionOutcomeSchema, listResultSchema } from "../../../../../domain/contract";
import { nextAction, pagingInput } from "../../shared/contract";
import { idempotencyKeySchema } from "../../shared/fragments";
import { type RepoScope, repoScopeArgs, repoScopeInput } from "../../shared/repo-scope";
import { defineAction, defineSpecTool } from "../../shared/spec";

const milestoneId = z
  .string()
  .min(1)
  .describe("Milestone number as a digit string (the `number` of a milestone) or its node id");

const dueDate = z
  .string()
  .min(1)
  .refine((v) => !Number.isNaN(Date.parse(v)), "must be an ISO 8601 date such as 2026-03-31")
  .describe("Due date, ISO 8601 (e.g. 2026-03-31 or 2026-03-31T00:00:00Z)");

// ---------------------------------------------------------------- outputs

/** A milestone as `list` shows it by default (`view: "summary"`). */
export const milestoneSummarySchema = z.object({
  id: z.string(),
  number: z.number().int(),
  title: z.string(),
  status: z.string(),
  dueDate: z.string().optional(),
});

export const milestoneSchema = milestoneSummarySchema.extend({
  description: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  url: z.string(),
  progress: z.object({ percent: z.number(), complete: z.number(), total: z.number() }).optional(),
});

/** Metrics of one milestone; `issues` only with `includeIssues` / `view: "detail"`. */
export const milestoneMetricsSchema = z.object({
  id: z.string(),
  title: z.string(),
  dueDate: z.string().nullable().optional(),
  openIssues: z.number().int(),
  closedIssues: z.number().int(),
  totalIssues: z.number().int(),
  completionPercentage: z.number(),
  status: z.string(),
  isOverdue: z.boolean(),
  isAtRisk: z.boolean(),
  daysRemaining: z.number().optional(),
  daysOverdue: z.number().optional(),
  issues: z.array(z.unknown()).optional(),
});

const deletionSchema = z.object({
  success: z.boolean(),
  dryRun: z.boolean(),
  message: z.string(),
  unassignedIssues: z.number().int().nonnegative().optional(),
});

/** What `update` with `dryRun` answers: nothing was written. */
export const closePreviewSchema = z.object({
  dryRun: z.literal(true),
  wouldClose: z.boolean(),
  openCount: z.number().int().nonnegative(),
  openIssues: z.array(z.object({ number: z.number().int(), title: z.string(), url: z.string() })),
  truncated: z.boolean(),
  message: z.string(),
});

// ---------------------------------------------------------------- actions

const list = defineAction({
  name: "list",
  effect: "read",
  summary:
    "List the repository's milestones, one page at a time, filtered and ordered by GitHub (id, number, title, status, due date)",
  input: z.strictObject({
    status: z
      .enum(["open", "closed", "all"])
      .default("open")
      .describe("Only milestones in this state"),
    sort: z
      .enum(["due_date", "created_at", "updated_at"])
      .default("due_date")
      .describe("Order by this field"),
    direction: z.enum(["asc", "desc"]).default("asc"),
    ...repoScopeInput,
    ...pagingInput({ defaultLimit: 30, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([milestoneSummarySchema, milestoneSchema])),
});

const getMetrics = defineAction({
  name: "get_metrics",
  effect: "read",
  summary:
    "Get one milestone's progress: open/closed issue counts, completion percentage, overdue and at-risk flags",
  input: z.strictObject({
    milestoneId,
    includeIssues: z.boolean().default(false).describe("Also list the milestone's issues"),
    ...repoScopeInput,
  }),
  output: milestoneMetricsSchema,
});

const getOverdue = defineAction({
  name: "get_overdue",
  effect: "read",
  summary:
    "List open milestones past their due date, oldest first, with progress metrics; more than `limit` is truncated:true with the full count in total; empty milestones (no issues) are counted once in emptyPastDue, not listed",
  input: z.strictObject({
    limit: z.number().int().min(1).max(100).default(10).describe("Milestones to return (1-100)"),
    ...repoScopeInput,
    view: pagingInput().view.describe(
      "summary: metrics only (default); detail: with each milestone's issues"
    ),
    includeEmpty: z
      .boolean()
      .default(false)
      .describe(
        "List milestones holding no issues too (default: left out and counted once in emptyPastDue)"
      ),
  }),
  output: listResultSchema(milestoneMetricsSchema).and(
    z.object({
      emptyPastDue: z
        .object({
          count: z.number().int().positive(),
          numbers: z.array(z.number().int()),
          note: z.string(),
          nextActions: z.array(z.object({ tool: z.string(), reason: z.string() }).loose()),
        })
        .optional(),
    })
  ),
});

const getUpcoming = defineAction({
  name: "get_upcoming",
  effect: "read",
  summary:
    "List open milestones due within the next N days, soonest first, with progress metrics; more than `limit` is truncated:true with the full count in total",
  input: z.strictObject({
    daysAhead: z.number().int().min(1).max(365).default(30).describe("Look-ahead window in days"),
    limit: z.number().int().min(1).max(100).default(10).describe("Milestones to return (1-100)"),
    ...repoScopeInput,
    view: pagingInput().view.describe(
      "summary: metrics only (default); detail: with each milestone's issues"
    ),
  }),
  output: listResultSchema(milestoneMetricsSchema),
});

const create = defineAction({
  name: "create",
  effect: "write",
  summary:
    "Create a milestone and return it; a duplicate title is refused by GitHub (422) — list first to check",
  input: z.strictObject({
    title: z.string().min(1).describe("Milestone title (unique in the repository)"),
    description: z.string().optional(),
    dueDate: dueDate.optional(),
    ...repoScopeInput,
    idempotencyKey: idempotencyKeySchema,
  }),
  output: actionOutcomeSchema(milestoneSchema),
});

const update = defineAction({
  name: "update",
  effect: "write",
  summary:
    "Change a milestone's title, description, due date or state (open/closed) and return it; no field given is ok:false NOTHING_TO_UPDATE; fields not given are left as they are. Closing a milestone that still has open issues is ok:false MILESTONE_HAS_OPEN_ITEMS unless confirm: true; dryRun: true writes nothing and previews the open issues that closing would leave behind",
  input: z.strictObject({
    milestoneId,
    title: z.string().min(1).optional(),
    description: z.string().optional(),
    dueDate: dueDate.optional(),
    state: z.enum(["open", "closed"]).optional().describe("closed finishes the milestone"),
    dryRun: z
      .boolean()
      .default(false)
      .describe("Preview only: write nothing; with state closed, list the open issues left behind"),
    confirm: z.boolean().default(false).describe("Close the milestone although open issues remain"),
    ...repoScopeInput,
  }),
  output: actionOutcomeSchema(z.union([milestoneSchema, closePreviewSchema])),
});

const remove = defineAction({
  name: "delete",
  effect: "destructive",
  summary:
    "Delete a milestone (its issues stay but lose it); with dryRun:true nothing is deleted and the answer says how many issues would lose it",
  input: z.strictObject({
    milestoneId,
    dryRun: z.boolean().default(false).describe("Preview only: report what would be deleted"),
    ...repoScopeInput,
  }),
  output: actionOutcomeSchema(deletionSchema),
});

export const manageMilestonesTool = defineSpecTool("manage_milestones", [
  list,
  getMetrics,
  getOverdue,
  getUpcoming,
  create,
  update,
  remove,
] as const);

export const manageMilestonesSchema = manageMilestonesTool.schema;

export type ManageMilestonesArgs = z.infer<typeof manageMilestonesSchema>;

/** The recommended read after a milestone changed: its progress. */
export function milestoneMetricsNextAction(id: string, reason: string, scope: RepoScope = {}) {
  return nextAction(
    manageMilestonesTool,
    { action: "get_metrics", milestoneId: id, ...repoScopeArgs(scope) },
    reason
  );
}
