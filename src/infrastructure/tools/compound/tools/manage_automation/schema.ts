import { z } from "zod";

export const manageAutomationSchema = z
  .object({
    action: z
      .enum(["list_workflows", "get_workflow", "delete_workflow"])
      .describe("The project automation workflow operation to perform"),
    // List
    projectId: z.string().optional(),
    // Get / Delete
    workflowId: z.string().optional(),
  })
  .describe(
    "Manage Project Automations — list, read and delete the automation workflows of a GitHub project"
  );

export type ManageAutomationArgs = z.infer<typeof manageAutomationSchema>;
