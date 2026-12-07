import type { ManageWorkflowsArgs } from "../../../schemas/workflow-schemas";
import { createGitHubFactory } from "../../../tool-factory";
import { unknownAction } from "../../shared/errors";

/**
 * Routes `manage_workflows` compound-tool actions to the GitHub Actions REST
 * endpoints directly via Octokit — workflow orchestration has no
 * ProjectManagementService facade counterpart, unlike the core PM tools.
 */
export async function executeManageWorkflows(args: ManageWorkflowsArgs): Promise<unknown> {
  const { action, owner, repo, workflowId, runId, ref, inputs, status, branch, limit, page } = args;
  const factory = createGitHubFactory(owner, repo);
  const octokit = factory.getOctokit();
  const { owner: repoOwner, repo: repoName } = factory.getConfig();
  const repoParams = { owner: repoOwner, repo: repoName };

  switch (action) {
    case "list_workflows": {
      const { data } = await octokit.rest.actions.listRepoWorkflows({
        ...repoParams,
        per_page: limit,
        page,
      });
      return data;
    }

    case "trigger_dispatch": {
      if (!workflowId) throw new Error("workflowId is required for trigger_dispatch");
      if (!ref) throw new Error("ref is required for trigger_dispatch");
      await octokit.rest.actions.createWorkflowDispatch({
        ...repoParams,
        workflow_id: workflowId,
        ref,
        inputs,
      });
      return { success: true, workflowId, ref };
    }

    case "get_run": {
      if (!runId) throw new Error("runId is required for get_run");
      const { data } = await octokit.rest.actions.getWorkflowRun({ ...repoParams, run_id: runId });
      return data;
    }

    case "list_runs": {
      if (!workflowId) throw new Error("workflowId is required for list_runs");
      const { data } = await octokit.rest.actions.listWorkflowRuns({
        ...repoParams,
        workflow_id: workflowId,
        status,
        branch,
        per_page: limit,
        page,
      });
      return data;
    }

    case "get_run_logs": {
      if (!runId) throw new Error("runId is required for get_run_logs");
      const response = await octokit.rest.actions.downloadWorkflowRunLogs({
        ...repoParams,
        run_id: runId,
      });
      // GitHub responds with a redirect to a time-limited archive URL;
      // Octokit follows it and exposes the resolved location as `response.url`.
      return { url: response.url };
    }

    case "cancel_run": {
      if (!runId) throw new Error("runId is required for cancel_run");
      await octokit.rest.actions.cancelWorkflowRun({ ...repoParams, run_id: runId });
      return { success: true, runId };
    }

    default:
      unknownAction("manage_workflows", action);
  }
}
