import { type ListResult, listFromRestPage, restPageFromCursor } from "../domain/contract";
import type {
  GitHubWorkflowRepository,
  RunStatus,
  Workflow,
  WorkflowRun,
} from "../infrastructure/github/repositories/GitHubWorkflowRepository";
import { type Attempt, attempt } from "./utils/refusal";
import { safeCall } from "./utils/safeCall";

/**
 * Service for GitHub Actions workflows and runs of one repository.
 *
 * Expected GitHub refusals (unknown workflow or run, a workflow without a
 * `workflow_dispatch` trigger, a run that already finished) come back as typed
 * failures; anything else is thrown in the MCP error contract.
 */
export class WorkflowService {
  constructor(private readonly repo: GitHubWorkflowRepository) {}

  async listWorkflowsPage(
    data: { limit?: number; cursor?: string } = {}
  ): Promise<ListResult<Workflow>> {
    return safeCall(async () => {
      const perPage = data.limit ?? 30;
      const page = restPageFromCursor(data.cursor);
      const result = await this.repo.listWorkflowsPage({ page, perPage });
      return listFromRestPage(result.items, {
        page,
        perPage,
        hasNext: result.hasNext,
        total: result.total,
      });
    });
  }

  /** One page of runs of `workflowId`, or of the whole repository when it is omitted. */
  async listRunsPage(data: {
    workflowId?: string | number;
    status?: RunStatus;
    branch?: string;
    limit?: number;
    cursor?: string;
  }): Promise<ListResult<WorkflowRun>> {
    return safeCall(async () => {
      const perPage = data.limit ?? 30;
      const page = restPageFromCursor(data.cursor);
      const result = await this.repo.listRunsPage({
        workflowId: data.workflowId,
        status: data.status,
        branch: data.branch,
        page,
        perPage,
      });
      return listFromRestPage(result.items, {
        page,
        perPage,
        hasNext: result.hasNext,
        total: result.total,
      });
    });
  }

  async getRun(runId: number): Promise<WorkflowRun> {
    return safeCall(() => this.repo.getRun(runId));
  }

  /** Starts a `workflow_dispatch` run. A workflow that cannot be dispatched is NOT_DISPATCHABLE. */
  async triggerDispatch(data: {
    workflowId: string | number;
    ref: string;
    inputs?: Record<string, string>;
  }): Promise<Attempt<{ workflowId: string | number; ref: string }>> {
    return attempt(
      async () => {
        await this.repo.triggerDispatch(data);
        return { workflowId: data.workflowId, ref: data.ref };
      },
      { 422: "NOT_DISPATCHABLE" }
    );
  }

  /** The time-limited archive URL of a run's logs; expired or missing logs are LOGS_UNAVAILABLE. */
  async getRunLogsUrl(runId: number): Promise<Attempt<{ url: string }>> {
    return attempt(async () => ({ url: await this.repo.getRunLogsUrl(runId) }), {
      404: "LOGS_UNAVAILABLE",
      410: "LOGS_UNAVAILABLE",
    });
  }

  /**
   * Cancels a run that has not finished. A finished run is RUN_NOT_CANCELLABLE;
   * with `dryRun` nothing is cancelled and `wouldCancel` says what a real call would do.
   */
  async cancelRun(
    runId: number,
    options: { dryRun?: boolean } = {}
  ): Promise<
    Attempt<{ cancelled: boolean; dryRun: boolean; wouldCancel: boolean; run: WorkflowRun }>
  > {
    const found = await attempt(() => this.repo.getRun(runId));
    if (!found.ok) return found;
    const run = found.value;
    const wouldCancel = run.status !== "completed";
    if (options.dryRun) {
      return { ok: true, value: { cancelled: false, dryRun: true, wouldCancel, run } };
    }
    if (!wouldCancel) {
      return {
        ok: false,
        code: "RUN_NOT_CANCELLABLE",
        message: `Run ${runId} already completed (${run.conclusion ?? "no conclusion"}).`,
      };
    }
    const cancelled = await attempt(() => this.repo.cancelRun(runId), {
      409: "RUN_NOT_CANCELLABLE",
    });
    if (!cancelled.ok) return cancelled;
    return { ok: true, value: { cancelled: true, dryRun: false, wouldCancel: true, run } };
  }
}
