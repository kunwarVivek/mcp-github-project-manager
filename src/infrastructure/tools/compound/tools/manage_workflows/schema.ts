import { z } from "zod";
import { actionOutcomeSchema, listResultSchema } from "../../../../../domain/contract";
import { pagingInput } from "../../shared/contract";
import { repoScopeInput } from "../../shared/repo-scope";
import { defineAction, defineSpecTool } from "../../shared/spec";

const runStatuses = [
  "completed",
  "action_required",
  "cancelled",
  "failure",
  "neutral",
  "skipped",
  "stale",
  "success",
  "timed_out",
  "in_progress",
  "queued",
  "requested",
  "waiting",
  "pending",
] as const;

/** A workflow as `list_workflows` shows it by default (`view: "summary"`). */
export const workflowSummarySchema = z.object({
  id: z.number().int(),
  name: z.string(),
  path: z.string(),
  state: z.string(),
});

const workflowDetailSchema = workflowSummarySchema.extend({ url: z.string() });

/** A run as `list_runs` shows it by default. */
export const runSummarySchema = z.object({
  id: z.number().int(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  branch: z.string(),
  event: z.string(),
  runNumber: z.number().int(),
  createdAt: z.string(),
  url: z.string(),
});

const runDetailSchema = runSummarySchema.extend({
  workflowId: z.number().int(),
  headSha: z.string(),
  attempt: z.number().int(),
  actor: z.string(),
  updatedAt: z.string(),
});

const workflowId = z
  .union([z.string().min(1), z.number().int().positive()])
  .describe("Workflow ID or file name (e.g. 'ci.yml')");
const runId = z.number().int().positive().describe("Workflow run ID (see `list_runs`)");

const listWorkflows = defineAction({
  name: "list_workflows",
  effect: "read",
  summary: "List the repository's GitHub Actions workflows, one page at a time",
  input: z.strictObject({
    ...repoScopeInput,
    ...pagingInput({ defaultLimit: 30, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([workflowSummarySchema, workflowDetailSchema])),
});

const triggerDispatch = defineAction({
  name: "trigger_dispatch",
  effect: "write",
  summary:
    "Start a run of a workflow that has a `workflow_dispatch` trigger on a branch or tag; the run appears in `list_runs` shortly after",
  input: z.strictObject({
    ...repoScopeInput,
    workflowId,
    ref: z.string().min(1).describe("Branch or tag to run the workflow on"),
    inputs: z
      .record(z.string(), z.string())
      .optional()
      .describe("Values for the inputs the workflow declares under `workflow_dispatch`"),
  }),
  output: actionOutcomeSchema(z.object({ workflowId, ref: z.string() })),
});

const getRun = defineAction({
  name: "get_run",
  effect: "read",
  summary: "Get one workflow run (status, conclusion, branch, commit, actor, timestamps)",
  input: z.strictObject({ ...repoScopeInput, runId }),
  output: runDetailSchema,
});

const listRuns = defineAction({
  name: "list_runs",
  effect: "read",
  summary:
    "List workflow runs, newest first, one page at a time; of one workflow or, without `workflowId`, of the whole repository",
  input: z.strictObject({
    ...repoScopeInput,
    workflowId: workflowId.optional(),
    status: z.enum(runStatuses).optional().describe("Filter by status or conclusion"),
    branch: z.string().min(1).optional().describe("Filter by branch"),
    ...pagingInput({ defaultLimit: 30, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([runSummarySchema, runDetailSchema])),
});

const getRunLogs = defineAction({
  name: "get_run_logs",
  effect: "read",
  summary:
    "Get the time-limited download URL of a run's log archive; LOGS_UNAVAILABLE when the logs expired or the run has none",
  input: z.strictObject({ ...repoScopeInput, runId }),
  output: actionOutcomeSchema(z.object({ url: z.string() })),
});

const cancelRun = defineAction({
  name: "cancel_run",
  effect: "destructive",
  summary:
    "Cancel a run that has not finished (RUN_NOT_CANCELLABLE otherwise); `dryRun` reports whether it would be cancelled",
  input: z.strictObject({
    ...repoScopeInput,
    runId,
    dryRun: z.boolean().default(false).describe("Only report whether the run would be cancelled"),
  }),
  output: actionOutcomeSchema(
    z.object({
      cancelled: z.boolean(),
      dryRun: z.boolean(),
      wouldCancel: z.boolean(),
      run: runDetailSchema,
    })
  ),
});

export const manageWorkflowsTool = defineSpecTool("manage_workflows", [
  listWorkflows,
  triggerDispatch,
  getRun,
  listRuns,
  getRunLogs,
  cancelRun,
] as const);

export const manageWorkflowsSchema = manageWorkflowsTool.schema;

export type ManageWorkflowsArgs = z.infer<typeof manageWorkflowsSchema>;
