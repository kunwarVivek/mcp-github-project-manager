import { safeCall } from "../../../../../services/utils/safeCall";
import { need, unknownAction } from "../../shared/errors";
import { getPMS } from "../../shared/services";
import type { ManageAutomationArgs } from "./schema";

export async function executeManageAutomation(args: ManageAutomationArgs): Promise<unknown> {
  const { action, ...rest } = args;
  const svc = getPMS();
  const req = <T>(value: T | undefined | null, field: string): T =>
    need(value, field, "manage_automation", action);

  switch (action) {
    case "list_workflows": {
      const projectId = req(rest.projectId, "projectId");
      return safeCall(async () => ({
        workflows: await svc.automation.listWorkflowDTOs(projectId),
      }));
    }
    case "get_workflow": {
      const workflowId = req(rest.workflowId, "workflowId");
      return safeCall(() => svc.automation.getWorkflowDTO(workflowId));
    }
    case "delete_workflow": {
      const workflowId = req(rest.workflowId, "workflowId");
      return safeCall(async () => {
        await svc.automation.deleteWorkflow(workflowId);
        return { success: true };
      });
    }
    default:
      unknownAction("manage_automation", action);
  }
}
