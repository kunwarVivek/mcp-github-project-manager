import { describe, expect, it, vi } from "vitest";
import { executeManageProject } from "../../../../../../infrastructure/tools/compound/tools/manage_project/executor";

const page = {
  items: [
    { id: "PVT_mine", number: 1, title: "Mine", url: "u1" },
    { id: "PVT_evil", number: 2, title: "Foreign", url: "u2" },
  ],
  total: 2,
  pageInfo: { hasMore: false },
  truncated: false,
  view: "summary",
};

vi.mock("../../../../../../infrastructure/tools/compound/shared/services", () => ({
  getPMS: () => ({ projects: { listProjectsPage: async () => page } }),
}));
vi.mock("../../../../../../infrastructure/tools/compound/shared/runtime", () => ({
  getProjectScopeGuard: () => ({
    filterProjects: async (p: typeof page) => ({
      ...p,
      items: p.items.filter((i) => i.id !== "PVT_evil"),
      total: undefined,
      truncated: true,
    }),
  }),
}));

describe("manage_project list", () => {
  it("returns only projects of allowed owners and marks the page truncated", async () => {
    const result = (await executeManageProject({
      action: "list",
      status: "active",
      limit: 10,
    } as never)) as { items: { id: string }[]; truncated: boolean };
    expect(result.items.map((i) => i.id)).toEqual(["PVT_mine"]);
    expect(result.truncated).toBe(true);
  });
});
