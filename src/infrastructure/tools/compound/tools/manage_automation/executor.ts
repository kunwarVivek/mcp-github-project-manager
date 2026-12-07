import { failedOutcome, okOutcome } from "../../../../../domain/contract";
import type { ProjectWorkflowDTO } from "../../../../../services/ProjectAutomationService";
import { nextAction, projectList } from "../../shared/contract";
import { unknownAction } from "../../shared/errors";
import { getPMS } from "../../shared/services";
import { type ManageAutomationArgs, manageAutomationTool } from "./schema";

const toSummary = ({ id, name, number, enabled }: ProjectWorkflowDTO) => ({
  id,
  name,
  number,
  enabled,
});

export async function executeManageAutomation(args: ManageAutomationArgs): Promise<unknown> {
  const svc = getPMS().automation;

  switch (args.action) {
    case "list_workflows": {
      const page = await svc.listWorkflowsPage(args.projectId, {
        limit: args.limit,
        cursor: args.cursor,
      });
      return projectList(page, args.view, toSummary);
    }
    case "get_workflow":
      return svc.getWorkflowDTO(args.workflowId);
    case "delete_workflow": {
      const result = await svc.deleteWorkflow(args.workflowId, { dryRun: args.dryRun });
      if (!result.ok) return failedOutcome(result.code, { state: { message: result.message } });
      return okOutcome(result.value, {
        nextActions: result.value.dryRun
          ? [
              nextAction(
                manageAutomationTool,
                { action: "delete_workflow", workflowId: args.workflowId, dryRun: false },
                `Delete automation '${result.value.workflow.name}' (cannot be recreated through the API)`
              ),
            ]
          : [
              nextAction(
                manageAutomationTool,
                { action: "list_workflows", projectId: result.value.workflow.projectId },
                "Confirm the automation is gone"
              ),
            ],
      });
    }
    default:
      return unknownAction("manage_automation", (args as { action: string }).action);
  }
}
