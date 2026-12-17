import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ActionOutcome,
  type ListResult,
  listResultViolations,
} from "../../../../../../domain/contract";
import { GitHubConfig } from "../../../../../../infrastructure/github/GitHubConfig";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeManageWorkflows } from "../../../../../../infrastructure/tools/compound/tools/manage_workflows/executor";
import { manageWorkflowsTool } from "../../../../../../infrastructure/tools/compound/tools/manage_workflows/schema";
import { asOctokit } from "../../../../../helpers/mockTypes";

const github = vi.hoisted(() => ({ octokit: undefined as unknown }));
vi.mock("../../../../../../infrastructure/tools/compound/shared/services", () => ({
  getRepoFactory: (scope?: { owner?: string; repo?: string }) => ({
    getOctokit: () => github.octokit,
    getConfig: () => new GitHubConfig(scope?.owner ?? "o", scope?.repo ?? "r"),
  }),
}));

const run = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  name: "CI",
  workflow_id: 5,
  status: "completed",
  conclusion: "success",
  head_branch: "main",
  event: "push",
  head_sha: "abc",
  run_number: id,
  run_attempt: 1,
  actor: { login: "alice" },
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:05:00Z",
  html_url: `https://github.com/o/r/actions/runs/${id}`,
  ...over,
});

const workflow = (id: number) => ({
  id,
  name: `wf ${id}`,
  path: `.github/workflows/wf${id}.yml`,
  state: "active",
  html_url: `https://github.com/o/r/actions/workflows/${id}`,
});

const httpError = (status: number, message: string) =>
  Object.assign(new Error(message), { status });

const outputOf = (action: string) => {
  const output = manageWorkflowsTool.specs.find((s) => s.name === action)?.output;
  if (!output) throw new Error(`${action} declares no output schema`);
  return output;
};

function expectValidNextActions(outcome: ActionOutcome) {
  for (const next of outcome.nextActions) {
    expect(next.tool).toBe("manage_workflows");
    expect(manageWorkflowsTool.schema.safeParse(next.args).success, JSON.stringify(next.args)).toBe(
      true
    );
  }
}

describe("manage_workflows", () => {
  const workflows = [1, 2, 3].map(workflow);
  let actions: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    actions = {
      listRepoWorkflows: vi.fn(async ({ page, per_page }: { page: number; per_page: number }) => ({
        data: {
          total_count: workflows.length,
          workflows: workflows.slice((page - 1) * per_page, page * per_page),
        },
        headers:
          page * per_page < workflows.length
            ? { link: `<https://api.github.com/x?page=${page + 1}>; rel="next"` }
            : {},
      })),
      createWorkflowDispatch: vi.fn(async () => ({ data: undefined })),
      getWorkflowRun: vi.fn(),
      listWorkflowRuns: vi.fn(async () => ({
        data: { total_count: 1, workflow_runs: [run(1)] },
        headers: {},
      })),
      listWorkflowRunsForRepo: vi.fn(async () => ({
        data: { total_count: 1, workflow_runs: [run(2)] },
        headers: {},
      })),
      downloadWorkflowRunLogs: vi.fn(),
      cancelWorkflowRun: vi.fn(async () => ({ data: {} })),
    };
    github.octokit = asOctokit({ rest: { actions } });
  });

  it("lists every workflow exactly once by following nextCursor and reports the total on the first page", async () => {
    const seen: number[] = [];
    const totals: Array<number | undefined> = [];
    let cursor: string | undefined;
    do {
      const page = (await executeManageWorkflows({
        action: "list_workflows",
        limit: 2,
        view: "summary",
        cursor,
      })) as ListResult<Record<string, unknown>>;
      expect(outputOf("list_workflows").safeParse(page).success).toBe(true);
      expect(listResultViolations(page)).toEqual([]);
      totals.push(page.total);
      for (const item of page.items) {
        expect(Object.keys(item).sort()).toEqual(["id", "name", "path", "state"]);
        seen.push(item.id as number);
      }
      cursor = page.pageInfo.nextCursor;
    } while (cursor);

    expect(seen).toEqual([1, 2, 3]);
    expect(totals).toEqual([3, undefined]);
  });

  it("lists runs of the whole repository without a workflow and of one workflow with it, passing the filters", async () => {
    const repoWide = (await executeManageWorkflows({
      action: "list_runs",
      status: "failure",
      branch: "main",
      limit: 30,
      view: "summary",
    })) as ListResult<{ id: number; runNumber: number }>;
    expect(repoWide.items.map((r) => r.id)).toEqual([2]);
    expect(actions.listWorkflowRunsForRepo).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failure", branch: "main", per_page: 30, page: 1 })
    );
    expect(actions.listWorkflowRuns).not.toHaveBeenCalled();

    const one = (await executeManageWorkflows({
      action: "list_runs",
      workflowId: "ci.yml",
      limit: 30,
      view: "detail",
    })) as ListResult<Record<string, unknown>>;
    expect(actions.listWorkflowRuns).toHaveBeenCalledWith(
      expect.objectContaining({ workflow_id: "ci.yml" })
    );
    expect(one.items[0]).toMatchObject({ headSha: "abc", actor: "alice", workflowId: 5 });
  });

  it("answers a workflow without a workflow_dispatch trigger as ok:false NOT_DISPATCHABLE", async () => {
    actions.createWorkflowDispatch.mockRejectedValueOnce(
      httpError(422, "Workflow does not have 'workflow_dispatch' trigger")
    );

    const outcome = (await executeManageWorkflows({
      action: "trigger_dispatch",
      workflowId: "ci.yml",
      ref: "main",
    })) as ActionOutcome;

    expect(outputOf("trigger_dispatch").safeParse(outcome).success).toBe(true);
    expect(outcome).toMatchObject({ ok: false, code: "NOT_DISPATCHABLE" });
    expect(outcome.state?.message).toMatch(/workflow_dispatch/);
  });

  it("dispatches a workflow and recommends finding the run on that branch", async () => {
    const outcome = (await executeManageWorkflows({
      action: "trigger_dispatch",
      workflowId: "ci.yml",
      ref: "release",
      inputs: { env: "prod" },
    })) as ActionOutcome;

    expect(outcome.ok).toBe(true);
    expect(actions.createWorkflowDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ workflow_id: "ci.yml", ref: "release", inputs: { env: "prod" } })
    );
    expect(outcome.nextActions[0].args).toMatchObject({
      action: "list_runs",
      workflowId: "ci.yml",
      branch: "release",
    });
    expectValidNextActions(outcome);
  });

  it("will not cancel a run that already finished: ok:false RUN_NOT_CANCELLABLE and no cancel request", async () => {
    actions.getWorkflowRun.mockResolvedValue({ data: run(7, { status: "completed" }) });

    const outcome = (await executeManageWorkflows({
      action: "cancel_run",
      runId: 7,
      dryRun: false,
    })) as ActionOutcome;

    expect(outputOf("cancel_run").safeParse(outcome).success).toBe(true);
    expect(outcome).toMatchObject({ ok: false, code: "RUN_NOT_CANCELLABLE" });
    expect(actions.cancelWorkflowRun).not.toHaveBeenCalled();
  });

  it("a cancel dry run only reports; the real call cancels a run in progress", async () => {
    actions.getWorkflowRun.mockResolvedValue({
      data: run(8, { status: "in_progress", conclusion: null }),
    });

    const preview = (await executeManageWorkflows({
      action: "cancel_run",
      runId: 8,
      dryRun: true,
    })) as ActionOutcome<{ wouldCancel: boolean; cancelled: boolean }>;
    expect(preview.data).toMatchObject({ wouldCancel: true, cancelled: false });
    expect(actions.cancelWorkflowRun).not.toHaveBeenCalled();
    expect(preview.nextActions[0]).toMatchObject({
      effect: "destructive",
      args: { action: "cancel_run", runId: 8, dryRun: false },
    });
    expectValidNextActions(preview);

    const real = (await executeManageWorkflows({
      action: "cancel_run",
      runId: 8,
      dryRun: false,
    })) as ActionOutcome<{ cancelled: boolean }>;
    expect(real.data?.cancelled).toBe(true);
    expect(actions.cancelWorkflowRun).toHaveBeenCalledTimes(1);
  });

  it("answers expired logs as ok:false LOGS_UNAVAILABLE and returns the URL otherwise", async () => {
    actions.downloadWorkflowRunLogs.mockRejectedValueOnce(httpError(410, "Gone"));
    const expired = (await executeManageWorkflows({
      action: "get_run_logs",
      runId: 3,
    })) as ActionOutcome;
    expect(expired).toMatchObject({ ok: false, code: "LOGS_UNAVAILABLE" });

    actions.downloadWorkflowRunLogs.mockResolvedValueOnce({ url: "https://logs.example/zip" });
    const available = (await executeManageWorkflows({
      action: "get_run_logs",
      runId: 3,
    })) as ActionOutcome<{ url: string }>;
    expect(outputOf("get_run_logs").safeParse(available).success).toBe(true);
    expect(available.data?.url).toBe("https://logs.example/zip");
  });

  it("names the unknown run in the NOT_FOUND hint and offers next actions", async () => {
    actions.getWorkflowRun.mockRejectedValueOnce(httpError(404, "Not Found"));
    const outcome = (await executeManageWorkflows({
      action: "cancel_run",
      runId: 987654,
      dryRun: true,
    })) as ActionOutcome;
    expect(outcome).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect((outcome.state as { hint?: string }).hint).toContain("987654");
    expect(outcome.nextActions.map((n) => n.tool)).toContain("discover_tools");
  });

  it("rejects the old page parameter and a missing ref, naming what is valid", () => {
    expect(explainInvalidCall(manageWorkflowsTool, { action: "list_runs", page: 2 })).toContain(
      "Unknown parameter 'page'"
    );
    expect(
      explainInvalidCall(manageWorkflowsTool, { action: "trigger_dispatch", workflowId: "ci.yml" })
    ).toContain("Missing required parameter 'ref'");
  });
});
