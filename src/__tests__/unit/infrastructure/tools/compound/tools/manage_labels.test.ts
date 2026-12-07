import { beforeEach, describe, expect, it, vi } from "vitest";
import { type ListResult, listResultViolations } from "../../../../../../domain/contract";
import type { RepositoryLabel } from "../../../../../../infrastructure/github/repositories/GitHubLabelRepository";
import { executeManageLabels } from "../../../../../../infrastructure/tools/compound/tools/manage_labels/executor";
import { manageLabelsTool } from "../../../../../../infrastructure/tools/compound/tools/manage_labels/schema";
import { LabelService } from "../../../../../../services/LabelService";
import { asFactory } from "../../../../../helpers/mockTypes";

const labels = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock("../../../../../../infrastructure/tools/compound/shared/services", () => ({
  getPMS: () => ({ labels: labels.service }),
}));

const all: RepositoryLabel[] = [
  { id: 1, name: "bug", color: "d73a4a", description: "Something is broken" },
  { id: 2, name: "docs", color: "0075ca", description: "" },
  { id: 3, name: "ux", color: "fef2c0", description: "Design" },
];

/** A repository that serves `all` in pages and counts the pages it was asked for. */
function pagedRepository() {
  const requested: number[] = [];
  return {
    requested,
    repo: {
      create: vi.fn(async (data: { name: string }) => ({
        id: 9,
        name: data.name,
        color: "ededed",
        description: "",
      })),
      listPage: vi.fn(async ({ page, perPage }: { page: number; perPage: number }) => {
        requested.push(page);
        return { items: all.slice((page - 1) * perPage, page * perPage) };
      }),
    },
  };
}

describe("manage_labels", () => {
  let fake: ReturnType<typeof pagedRepository>;

  beforeEach(() => {
    fake = pagedRepository();
    labels.service = new LabelService(asFactory({ createLabelRepository: () => fake.repo }));
  });

  it("lists every label across pages by following nextCursor, in the summary view by default", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (await executeManageLabels({
        action: "list",
        limit: 2,
        view: "summary",
        cursor,
      })) as ListResult<Record<string, unknown>>;
      expect(outputOf("list").safeParse(page).success).toBe(true);
      expect(listResultViolations(page)).toEqual([]);
      expect(page.view).toBe("summary");
      for (const item of page.items) {
        expect(Object.keys(item).sort()).toEqual(["color", "description", "name"]);
        seen.push(item.name as string);
      }
      cursor = page.pageInfo.nextCursor;
    } while (cursor);

    expect(seen).toEqual(["bug", "docs", "ux"]);
    // Two pages were enough: the short second page ended the walk.
    expect(fake.requested).toEqual([1, 2]);
  });

  it("returns full entities in the detail view", async () => {
    const page = (await executeManageLabels({
      action: "list",
      limit: 100,
      view: "detail",
    })) as ListResult<RepositoryLabel>;

    expect(page.view).toBe("detail");
    expect(page.items[0]).toEqual(all[0]);
    expect(page.pageInfo.hasMore).toBe(false);
  });

  it("rejects a cursor that is not one of ours instead of silently restarting", async () => {
    await expect(
      executeManageLabels({ action: "list", limit: 2, view: "summary", cursor: "bogus" })
    ).rejects.toThrow(/Invalid cursor/);
    expect(fake.repo.listPage).not.toHaveBeenCalled();
  });

  it("creates a label and recommends a follow-up call that is valid for the tool", async () => {
    const outcome = await executeManageLabels({ action: "create", name: "perf" });

    expect(outputOf("create").safeParse(outcome).success).toBe(true);
    const { ok, data, nextActions } = outcome as {
      ok: boolean;
      data: RepositoryLabel;
      nextActions: Array<{ tool: string; args: unknown; effect: string }>;
    };
    expect(ok).toBe(true);
    expect(data.name).toBe("perf");
    expect(nextActions.length).toBeGreaterThan(0);
    for (const next of nextActions) {
      expect(next.tool).toBe("manage_labels");
      expect(manageLabelsTool.schema.safeParse(next.args).success).toBe(true);
      expect(next.effect).toBe("read");
    }
  });
});

/** The published output contract of an action. */
function outputOf(action: string) {
  const output = manageLabelsTool.specs.find((s) => s.name === action)?.output;
  if (!output) throw new Error(`${action} declares no output schema`);
  return output;
}
