import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectWorkflow,
  ProjectWorkflowRepository,
} from "../../../../../../domain/automation-types";
import {
  type ActionOutcome,
  type ListResult,
  listResultViolations,
} from "../../../../../../domain/contract";
import type { ProjectRepository } from "../../../../../../domain/types";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeManageAutomation } from "../../../../../../infrastructure/tools/compound/tools/manage_automation/executor";
import { manageAutomationTool } from "../../../../../../infrastructure/tools/compound/tools/manage_automation/schema";
import { ProjectAutomationService } from "../../../../../../services/ProjectAutomationService";

const pms = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock("../../../../../../infrastructure/tools/compound/shared/services", () => ({
  getPMS: () => ({ automation: pms.service }),
}));

const PROJECT = "PVT_1";

const workflow = (n: number): ProjectWorkflow => ({
  id: `PVW_${n}`,
  name: `Automation ${n}`,
  number: n,
  enabled: n !== 2,
  projectId: PROJECT,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-02-01T00:00:00Z"),
});

const outputOf = (action: string) => {
  const output = manageAutomationTool.specs.find((s) => s.name === action)?.output;
  if (!output) throw new Error(`${action} declares no output schema`);
  return output;
};

describe("manage_automation", () => {
  const all = [1, 2, 3].map(workflow);
  let repo: {
    findById: ReturnType<typeof vi.fn>;
    findPageByProject: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    repo = {
      findById: vi.fn(async (id: string) => all.find((w) => w.id === id) ?? null),
      // GraphQL-style connection: the cursor is the index to continue after.
      findPageByProject: vi.fn(
        async (_project: string, { limit, after }: { limit: number; after?: string }) => {
          const start = after === undefined ? 0 : Number(after);
          const end = start + limit;
          return {
            nodes: all.slice(start, end),
            pageInfo: { hasNextPage: end < all.length, endCursor: String(end) },
            totalCount: all.length,
          };
        }
      ),
      delete: vi.fn(async () => undefined),
    };
    pms.service = new ProjectAutomationService(
      repo as unknown as ProjectWorkflowRepository,
      {
        findById: vi.fn(async () => ({ id: PROJECT, fields: [] })),
      } as unknown as ProjectRepository,
      { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    );
  });

  it("lists every automation exactly once by following nextCursor — no silent cap at the first page", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (await executeManageAutomation({
        action: "list_workflows",
        projectId: PROJECT,
        limit: 2,
        view: "summary",
        cursor,
      })) as ListResult<Record<string, unknown>>;
      expect(outputOf("list_workflows").safeParse(page).success).toBe(true);
      expect(listResultViolations(page)).toEqual([]);
      for (const item of page.items) {
        expect(Object.keys(item).sort()).toEqual(["enabled", "id", "name", "number"]);
        seen.push(item.id as string);
      }
      cursor = page.pageInfo.nextCursor;
    } while (cursor);

    expect(seen).toEqual(["PVW_1", "PVW_2", "PVW_3"]);
  });

  it("returns project and timestamps in the detail view", async () => {
    const page = (await executeManageAutomation({
      action: "list_workflows",
      projectId: PROJECT,
      limit: 10,
      view: "detail",
    })) as ListResult<Record<string, unknown>>;

    expect(page.items[0]).toMatchObject({
      projectId: PROJECT,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  });

  it("a delete dry run deletes nothing and recommends the real delete as destructive", async () => {
    const outcome = (await executeManageAutomation({
      action: "delete_workflow",
      workflowId: "PVW_2",
      dryRun: true,
    })) as ActionOutcome<{ deleted: boolean; workflow: { name: string } }>;

    expect(outputOf("delete_workflow").safeParse(outcome).success).toBe(true);
    expect(outcome.data).toMatchObject({ deleted: false, workflow: { name: "Automation 2" } });
    expect(repo.delete).not.toHaveBeenCalled();
    expect(outcome.nextActions[0]).toMatchObject({
      effect: "destructive",
      args: { action: "delete_workflow", workflowId: "PVW_2", dryRun: false },
    });
    for (const next of outcome.nextActions) {
      expect(manageAutomationTool.schema.safeParse(next.args).success).toBe(true);
    }
  });

  it("deletes a workflow and recommends confirming; an unknown workflow is ok:false NOT_FOUND and nothing is deleted", async () => {
    const done = (await executeManageAutomation({
      action: "delete_workflow",
      workflowId: "PVW_1",
      dryRun: false,
    })) as ActionOutcome<{ deleted: boolean }>;
    expect(done.data?.deleted).toBe(true);
    expect(repo.delete).toHaveBeenCalledWith("PVW_1");
    for (const next of done.nextActions) {
      expect(manageAutomationTool.schema.safeParse(next.args).success).toBe(true);
    }

    const missing = (await executeManageAutomation({
      action: "delete_workflow",
      workflowId: "PVW_404",
      dryRun: false,
    })) as ActionOutcome;
    expect(missing).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect((missing.state as { hint?: string }).hint).toContain("PVW_404");
    expect(missing.nextActions.map((n) => n.tool)).toContain("discover_tools");
    expect(repo.delete).toHaveBeenCalledTimes(1);
  });

  it("rejects an unknown parameter and a missing required one, naming what is valid", () => {
    expect(
      explainInvalidCall(manageAutomationTool, {
        action: "list_workflows",
        projectId: "p",
        page: 2,
      })
    ).toContain("Unknown parameter 'page'");
    expect(explainInvalidCall(manageAutomationTool, { action: "get_workflow" })).toContain(
      "Missing required parameter 'workflowId'"
    );
  });
});
