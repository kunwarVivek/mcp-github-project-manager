import { z } from "zod";
import { actionOutcomeSchema, listResultSchema } from "../../../../../domain/contract";
import { pagingInput } from "../../shared/contract";
import { defineAction, defineSpecTool } from "../../shared/spec";

/** A project automation as `list_workflows` shows it by default (`view: "summary"`). */
export const automationSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  number: z.number().int(),
  enabled: z.boolean(),
});

const automationDetailSchema = automationSummarySchema.extend({
  projectId: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const workflowId = z.string().min(1).describe("Automation (ProjectV2Workflow) node ID");

const listWorkflows = defineAction({
  name: "list_workflows",
  effect: "read",
  summary: "List the automation workflows of a project, one page at a time (name, number, enabled)",
  input: z.strictObject({
    projectId: z.string().min(1).describe("Project node ID"),
    ...pagingInput({ defaultLimit: 50, maxLimit: 100 }),
  }),
  output: listResultSchema(z.union([automationSummarySchema, automationDetailSchema])),
});

const getWorkflow = defineAction({
  name: "get_workflow",
  effect: "read",
  summary: "Get one project automation workflow (name, number, enabled, timestamps)",
  input: z.strictObject({ workflowId }),
  output: automationDetailSchema,
});

const deleteWorkflow = defineAction({
  name: "delete_workflow",
  effect: "destructive",
  summary:
    "Delete a project automation workflow (irreversible: the API cannot recreate it); `dryRun` reports what would be deleted",
  input: z.strictObject({
    workflowId,
    dryRun: z.boolean().default(false).describe("Only report what would be deleted"),
  }),
  output: actionOutcomeSchema(
    z.object({ deleted: z.boolean(), dryRun: z.boolean(), workflow: automationDetailSchema })
  ),
});

export const manageAutomationTool = defineSpecTool("manage_automation", [
  listWorkflows,
  getWorkflow,
  deleteWorkflow,
] as const);

export const manageAutomationSchema = manageAutomationTool.schema;

export type ManageAutomationArgs = z.infer<typeof manageAutomationSchema>;
