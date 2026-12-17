import { type ActionOutcome, okOutcome } from "../../../../../domain/contract";
import { WorkflowService } from "../../../../../services/WorkflowService";
import {
  GitHubWorkflowRepository,
  type Workflow,
  type WorkflowRun,
} from "../../../../github/repositories/GitHubWorkflowRepository";
import { nextAction, projectList } from "../../shared/contract";
import { refusedOutcome, unknownAction } from "../../shared/errors";
import { getRepoFactory } from "../../shared/services";
import { type ManageWorkflowsArgs, manageWorkflowsTool } from "./schema";

const workflowSummary = ({ id, name, path, state }: Workflow) => ({ id, name, path, state });

const runSummary = ({
  id,
  name,
  status,
  conclusion,
  branch,
  event,
  runNumber,
  createdAt,
  url,
}: WorkflowRun) => ({ id, name, status, conclusion, branch, event, runNumber, createdAt, url });

/** Self-constructed per call (ADR-006): the target repository can differ per call. */
function workflowService(args: { owner?: string; repo?: string }): WorkflowService {
  const factory = getRepoFactory(args);
  return new WorkflowService(
    new GitHubWorkflowRepository(factory.getOctokit(), factory.getConfig())
  );
}

const refused = (
  result: { code: string; message: string },
  id: string | number
): ActionOutcome<never> => refusedOutcome(result, "manage_workflows", id);

export async function executeManageWorkflows(args: ManageWorkflowsArgs): Promise<unknown> {
  const svc = workflowService(args);
  const scope = {
    ...(args.owner ? { owner: args.owner } : {}),
    ...(args.repo ? { repo: args.repo } : {}),
  };

  switch (args.action) {
    case "list_workflows": {
      const page = await svc.listWorkflowsPage({ limit: args.limit, cursor: args.cursor });
      return projectList(page, args.view, workflowSummary);
    }
    case "trigger_dispatch": {
      const result = await svc.triggerDispatch({
        workflowId: args.workflowId,
        ref: args.ref,
        inputs: args.inputs,
      });
      if (!result.ok) return refused(result, args.workflowId);
      return okOutcome(result.value, {
        nextActions: [
          nextAction(
            manageWorkflowsTool,
            { action: "list_runs", workflowId: args.workflowId, branch: args.ref, ...scope },
            "Find the run that was just requested (it may take a few seconds to appear)"
          ),
        ],
      });
    }
    case "get_run":
      return svc.getRun(args.runId);
    case "list_runs": {
      const page = await svc.listRunsPage({
        workflowId: args.workflowId,
        status: args.status,
        branch: args.branch,
        limit: args.limit,
        cursor: args.cursor,
      });
      return projectList(page, args.view, runSummary);
    }
    case "get_run_logs": {
      const result = await svc.getRunLogsUrl(args.runId);
      return result.ok ? okOutcome(result.value) : refused(result, args.runId);
    }
    case "cancel_run": {
      const result = await svc.cancelRun(args.runId, { dryRun: args.dryRun });
      if (!result.ok) return refused(result, args.runId);
      const { value } = result;
      return okOutcome(value, {
        nextActions:
          value.dryRun && value.wouldCancel
            ? [
                nextAction(
                  manageWorkflowsTool,
                  { action: "cancel_run", runId: args.runId, dryRun: false, ...scope },
                  `Cancel run ${args.runId} (${value.run.status})`
                ),
              ]
            : [
                nextAction(
                  manageWorkflowsTool,
                  { action: "get_run", runId: args.runId, ...scope },
                  "Check the run's status"
                ),
              ],
      });
    }
    default:
      return unknownAction("manage_workflows", (args as { action: string }).action);
  }
}
