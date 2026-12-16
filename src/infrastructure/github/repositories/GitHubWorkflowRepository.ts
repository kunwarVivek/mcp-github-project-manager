import { restHasNext } from "../../../domain/contract";
import { BaseGitHubRepository } from "./BaseRepository";

/** A GitHub Actions workflow definition. */
export interface Workflow {
  id: number;
  name: string;
  path: string;
  state: string;
  url: string;
}

/** One execution of a workflow. */
export interface WorkflowRun {
  id: number;
  name: string;
  workflowId: number;
  status: string;
  conclusion: string | null;
  branch: string;
  event: string;
  headSha: string;
  runNumber: number;
  attempt: number;
  actor: string;
  createdAt: string;
  updatedAt: string;
  url: string;
}

interface RawRun {
  id: number;
  name?: string | null;
  workflow_id: number;
  status: string | null;
  conclusion: string | null;
  head_branch: string | null;
  event: string;
  head_sha: string;
  run_number: number;
  run_attempt?: number;
  actor?: { login: string } | null;
  created_at: string;
  updated_at: string;
  html_url: string;
}

function toRun(raw: RawRun): WorkflowRun {
  return {
    id: raw.id,
    name: raw.name ?? "",
    workflowId: raw.workflow_id,
    status: raw.status ?? "unknown",
    conclusion: raw.conclusion,
    branch: raw.head_branch ?? "",
    event: raw.event,
    headSha: raw.head_sha,
    runNumber: raw.run_number,
    attempt: raw.run_attempt ?? 1,
    actor: raw.actor?.login ?? "unknown",
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    url: raw.html_url,
  };
}

export type RunStatus =
  | "completed"
  | "action_required"
  | "cancelled"
  | "failure"
  | "neutral"
  | "skipped"
  | "stale"
  | "success"
  | "timed_out"
  | "in_progress"
  | "queued"
  | "requested"
  | "waiting"
  | "pending";

/** REST access to GitHub Actions workflows and runs of the configured repository. */
export class GitHubWorkflowRepository extends BaseGitHubRepository {
  private get scope() {
    return { owner: this.owner, repo: this.repo };
  }

  async listWorkflowsPage(options: { page: number; perPage: number }): Promise<{
    items: Workflow[];
    total: number;
    hasNext?: boolean;
  }> {
    const response = await this.executor.run(
      "rest",
      () =>
        this.octokit.rest.actions.listRepoWorkflows({
          ...this.scope,
          per_page: options.perPage,
          page: options.page,
        }),
      "listing workflows",
      { idempotent: true }
    );
    return {
      items: response.data.workflows.map((w) => ({
        id: w.id,
        name: w.name,
        path: w.path,
        state: w.state,
        url: w.html_url,
      })),
      total: response.data.total_count,
      hasNext: restHasNext(response.headers?.link),
    };
  }

  async triggerDispatch(options: {
    workflowId: string | number;
    ref: string;
    inputs?: Record<string, string>;
  }): Promise<void> {
    await this.executor.run(
      "rest",
      () =>
        this.octokit.rest.actions.createWorkflowDispatch({
          ...this.scope,
          workflow_id: options.workflowId,
          ref: options.ref,
          inputs: options.inputs,
        }),
      `dispatching workflow ${options.workflowId}`,
      { idempotent: false }
    );
  }

  async getRun(runId: number): Promise<WorkflowRun> {
    const response = await this.executor.run(
      "rest",
      () => this.octokit.rest.actions.getWorkflowRun({ ...this.scope, run_id: runId }),
      `getting workflow run ${runId}`,
      { idempotent: true }
    );
    return toRun(response.data);
  }

  /** One page of runs of one workflow, or of the whole repository when `workflowId` is omitted. */
  async listRunsPage(options: {
    workflowId?: string | number;
    status?: RunStatus;
    branch?: string;
    page: number;
    perPage: number;
  }): Promise<{ items: WorkflowRun[]; total: number; hasNext?: boolean }> {
    const filters = {
      ...this.scope,
      status: options.status,
      branch: options.branch,
      per_page: options.perPage,
      page: options.page,
    };
    const response = await this.executor.run(
      "rest",
      () =>
        options.workflowId === undefined
          ? this.octokit.rest.actions.listWorkflowRunsForRepo(filters)
          : this.octokit.rest.actions.listWorkflowRuns({
              ...filters,
              workflow_id: options.workflowId,
            }),
      "listing workflow runs",
      { idempotent: true }
    );
    return {
      items: response.data.workflow_runs.map(toRun),
      total: response.data.total_count,
      hasNext: restHasNext(response.headers?.link),
    };
  }

  /**
   * GitHub answers with a redirect to a time-limited archive; Octokit follows it
   * and exposes the resolved location as `url`.
   */
  async getRunLogsUrl(runId: number): Promise<string> {
    const response = await this.executor.run(
      "rest",
      () => this.octokit.rest.actions.downloadWorkflowRunLogs({ ...this.scope, run_id: runId }),
      `getting logs of workflow run ${runId}`,
      { idempotent: true }
    );
    return response.url;
  }

  async cancelRun(runId: number): Promise<void> {
    await this.executor.run(
      "rest",
      () => this.octokit.rest.actions.cancelWorkflowRun({ ...this.scope, run_id: runId }),
      `cancelling workflow run ${runId}`,
      { idempotent: false }
    );
  }
}
