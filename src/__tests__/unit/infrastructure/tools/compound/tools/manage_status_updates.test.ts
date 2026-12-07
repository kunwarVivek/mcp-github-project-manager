import { beforeEach, describe, expect, it, vi } from "vitest";
import { type ListResult, listResultViolations } from "../../../../../../domain/contract";
import { StatusUpdateStatus } from "../../../../../../infrastructure/github/repositories/types";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeManageStatusUpdates } from "../../../../../../infrastructure/tools/compound/tools/manage_status_updates/executor";
import { manageStatusUpdatesTool } from "../../../../../../infrastructure/tools/compound/tools/manage_status_updates/schema";
import { ProjectStatusService } from "../../../../../../services/ProjectStatusService";
import { asFactory } from "../../../../../helpers/mockTypes";

const pms = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock("../../../../../../infrastructure/tools/compound/shared/services", () => ({
  getPMS: () => pms.value,
}));

const PROJECT = "PVT_1";
const update = (n: number, body = `Update ${n}`) => ({
  id: `PVTSU_${n}`,
  body,
  bodyHTML: `<p>${body}</p>`,
  status: StatusUpdateStatus.ON_TRACK,
  createdAt: `2026-01-0${n}T00:00:00Z`,
  creator: { login: "octo" },
});
const all = [1, 2, 3].map((n) => update(n));

/** The GitHub boundary: a GraphQL connection served `first` at a time, cursor = last index. */
function fakeStatusRepository() {
  return {
    listStatusUpdates: vi.fn(async (_project: string, first: number, after?: string) => {
      const start = after === undefined ? 0 : Number(after);
      const statusUpdates = all.slice(start, start + first);
      const end = start + statusUpdates.length;
      return {
        statusUpdates,
        pageInfo: { hasNextPage: end < all.length, endCursor: String(end) },
        totalCount: all.length,
      };
    }),
    createStatusUpdate: vi.fn(async (_project: string, body: string) => update(9, body)),
    getStatusUpdate: vi.fn(async (id: string) => all.find((u) => u.id === id) ?? null),
  };
}

let repo: ReturnType<typeof fakeStatusRepository>;

beforeEach(() => {
  repo = fakeStatusRepository();
  pms.value = {
    projects: new ProjectStatusService(asFactory({ createStatusUpdateRepository: () => repo })),
  };
});

const outputOf = (action: string) => {
  const output = manageStatusUpdatesTool.specs.find((s) => s.name === action)?.output;
  if (!output) throw new Error(`${action} declares no output schema`);
  return output;
};

describe("manage_status_updates list", () => {
  it("returns every update exactly once when following nextCursor, as summaries by default", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (await executeManageStatusUpdates({
        action: "list",
        projectId: PROJECT,
        limit: 2,
        view: "summary",
        cursor,
      })) as ListResult<Record<string, unknown>>;
      expect(outputOf("list").safeParse(page).success).toBe(true);
      expect(listResultViolations(page)).toEqual([]);
      for (const item of page.items) {
        expect(item).not.toHaveProperty("bodyHTML");
        seen.push(item.id as string);
      }
      cursor = page.pageInfo.nextCursor;
    } while (cursor);

    expect(seen).toEqual(["PVTSU_1", "PVTSU_2", "PVTSU_3"]);
  });

  it("truncates a long body to an excerpt in the summary and keeps it whole in detail", async () => {
    const long = "x".repeat(500);
    repo.listStatusUpdates.mockResolvedValue({
      statusUpdates: [update(1, long)],
      pageInfo: { hasNextPage: false, endCursor: "1" },
      totalCount: 1,
    });

    const summary = (await executeManageStatusUpdates({
      action: "list",
      projectId: PROJECT,
      limit: 10,
      view: "summary",
    })) as ListResult<{ excerpt: string }>;
    const detail = (await executeManageStatusUpdates({
      action: "list",
      projectId: PROJECT,
      limit: 10,
      view: "detail",
    })) as ListResult<{ body: string }>;

    expect(summary.items[0].excerpt.length).toBeLessThan(long.length);
    expect(detail.items[0].body).toBe(long);
  });

  it("rejects a cursor that is not one of ours", async () => {
    await expect(
      executeManageStatusUpdates({
        action: "list",
        projectId: PROJECT,
        limit: 2,
        view: "summary",
        cursor: "bogus",
      })
    ).rejects.toThrow(/Invalid cursor/);
    expect(repo.listStatusUpdates).not.toHaveBeenCalled();
  });
});

describe("manage_status_updates create / get", () => {
  it("posts the update and recommends a valid follow-up call", async () => {
    const outcome = await executeManageStatusUpdates({
      action: "create",
      projectId: PROJECT,
      body: "Landing Friday",
      status: "AT_RISK",
    });

    expect(outputOf("create").safeParse(outcome).success).toBe(true);
    expect(outcome).toMatchObject({ ok: true, data: { id: "PVTSU_9", body: "Landing Friday" } });
    expect(repo.createStatusUpdate).toHaveBeenCalledWith(
      PROJECT,
      "Landing Friday",
      expect.objectContaining({ status: StatusUpdateStatus.AT_RISK })
    );
    const { nextActions } = outcome as { nextActions: Array<{ args: unknown }> };
    for (const next of nextActions) {
      expect(manageStatusUpdatesTool.schema.safeParse(next.args).success).toBe(true);
    }
  });

  it("answers an unknown id with ok:false STATUS_UPDATE_NOT_FOUND, not null", async () => {
    const outcome = await executeManageStatusUpdates({
      action: "get",
      statusUpdateId: "PVTSU_missing",
    });

    expect(outcome).toMatchObject({ ok: false, code: "STATUS_UPDATE_NOT_FOUND" });
  });

  it("returns the update with its full body", async () => {
    const outcome = await executeManageStatusUpdates({ action: "get", statusUpdateId: "PVTSU_2" });

    expect(outputOf("get").safeParse(outcome).success).toBe(true);
    expect(outcome).toMatchObject({
      ok: true,
      data: { id: "PVTSU_2", creator: { login: "octo" } },
    });
  });
});

describe("manage_status_updates input guard", () => {
  it("rejects an invalid status, a malformed date and the retired `first`/`after` paging", () => {
    expect(
      explainInvalidCall(manageStatusUpdatesTool, {
        action: "create",
        projectId: PROJECT,
        body: "b",
        status: "GREAT",
      })
    ).toBeDefined();
    expect(
      explainInvalidCall(manageStatusUpdatesTool, {
        action: "create",
        projectId: PROJECT,
        body: "b",
        targetDate: "next friday",
      })
    ).toMatch(/targetDate/);
    expect(
      explainInvalidCall(manageStatusUpdatesTool, {
        action: "list",
        projectId: PROJECT,
        first: 5,
      })
    ).toMatch(/Unknown parameter 'first'/);
  });
});
