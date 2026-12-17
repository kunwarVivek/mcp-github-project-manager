import { beforeEach, describe, expect, it, vi } from "vitest";
import { type ListResult, listResultViolations } from "../../../../../../domain/contract";
import { ResourceNotFoundError, ResourceType } from "../../../../../../domain/resource-types";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeManageSprints } from "../../../../../../infrastructure/tools/compound/tools/manage_sprints/executor";
import { manageSprintsTool } from "../../../../../../infrastructure/tools/compound/tools/manage_sprints/schema";
import { IterationService } from "../../../../../../services/IterationService";
import { SprintPlanningService } from "../../../../../../services/SprintPlanningService";
import { asFactory } from "../../../../../helpers/mockTypes";

const pms = vi.hoisted(() => ({ value: undefined as unknown, scopes: [] as unknown[] }));
const load = vi.hoisted(() => ({ sprintLoad: undefined as unknown }));
vi.mock("../../../../../../infrastructure/tools/compound/shared/services", () => ({
  getPMS: (scope?: unknown) => {
    pms.scopes.push(scope);
    return pms.value;
  },
  getBriefService: () => ({ sprintLoad: load.sprintLoad }),
}));

const PROJECT = "PVT_1";
const sprint = (n: number, status = "planned", issues: string[] = []) => ({
  id: `S_${n}`,
  title: `Sprint ${n}`,
  // An iteration has no description: the repository answers none, the goal is stored elsewhere.
  description: "",
  startDate: "2026-01-01T00:00:00.000Z",
  endDate: "2026-01-15T00:00:00.000Z",
  status,
  issues,
  projectId: PROJECT,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

/** The GitHub boundary of the sprint service: what the sprint repository would answer. */
function fakeSprintRepository(sprints = [1, 2, 3, 4, 5].map((n) => sprint(n))) {
  return {
    findAll: vi.fn(async () => sprints),
    findById: vi.fn(async (id: string) => sprints.find((s) => s.id === id) ?? null),
    findCurrent: vi.fn(async () => sprints.find((s) => s.status === "active") ?? null),
    create: vi.fn(async (data: { title: string }) => ({ ...sprint(9), title: data.title })),
    update: vi.fn(async (_id: string, data: Record<string, unknown>) => ({
      ...sprint(1),
      ...data,
    })),
    delete: vi.fn(async () => undefined),
    addIssues: vi.fn(),
    removeIssues: vi.fn(),
    getSprintItems: vi.fn(async () => ({
      items: [
        { itemId: "PVTI_1", issueId: "I_1", issueNumber: 1, state: "OPEN" },
        { itemId: "PVTI_2", issueId: "I_2", issueNumber: 2, state: "CLOSED" },
        { itemId: "PVTI_3", issueId: "I_3", issueNumber: 3, state: "OPEN" },
      ],
      truncated: false,
    })),
    getIssues: vi.fn(async () => []),
  };
}

let repo: ReturnType<typeof fakeSprintRepository>;
/** Project status updates as GitHub keeps them: newest first; `failWrites` simulates a refused write. */
const statusUpdates: Array<{ body: string }> = [];
let failWrites = false;
const statusRepository = {
  createStatusUpdate: vi.fn(async (_project: string, body: string) => {
    if (failWrites) throw new Error("Resource not accessible by integration");
    statusUpdates.unshift({ body });
    return { id: "SU_1" };
  }),
  listStatusUpdates: vi.fn(async () => ({
    statusUpdates: [...statusUpdates],
    pageInfo: { hasNextPage: false },
    totalCount: statusUpdates.length,
  })),
};
const fieldValues = { setFieldValue: vi.fn() };
const templates = { listProjectFields: vi.fn() };

beforeEach(() => {
  load.sprintLoad = vi.fn(async () => ({
    unit: "points",
    capacity: 10,
    committed: 4,
    isOvercommitted: false,
    by: 0,
  }));
  repo = fakeSprintRepository();
  statusUpdates.length = 0;
  failWrites = false;
  pms.scopes.length = 0;
  fieldValues.setFieldValue.mockReset();
  templates.listProjectFields.mockReset().mockResolvedValue([
    {
      id: "PVTF_iter",
      name: "Sprint",
      type: "iteration",
      config: {
        iterations: [{ id: "iter-1", title: "Sprint 1", startDate: "2026-01-01", duration: 14 }],
      },
    },
  ]);
  pms.value = {
    sprints: new SprintPlanningService(
      asFactory({
        createSprintRepository: () => repo,
        createIssueRepository: () => ({}),
        createStatusUpdateRepository: () => statusRepository,
      })
    ),
    iterations: new IterationService(fieldValues as never, templates as never, {} as never),
  };
});

const outputOf = (action: string) => {
  const output = manageSprintsTool.specs.find((s) => s.name === action)?.output;
  if (!output) throw new Error(`${action} declares no output schema`);
  return output;
};

/** Every recommended call must be accepted by the tool it names. */
function expectValidNextActions(outcome: unknown) {
  const { nextActions } = outcome as { nextActions: Array<{ tool: string; args: unknown }> };
  expect(nextActions.length).toBeGreaterThan(0);
  for (const next of nextActions) {
    expect(next.tool).toBe("manage_sprints");
    expect(manageSprintsTool.schema.safeParse(next.args).success).toBe(true);
  }
}

describe("manage_sprints list", () => {
  it("returns every sprint exactly once when following nextCursor", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (await executeManageSprints({
        action: "list",
        projectId: PROJECT,
        status: "all",
        limit: 2,
        view: "summary",
        cursor,
      })) as ListResult<Record<string, unknown>>;
      expect(outputOf("list").safeParse(page).success).toBe(true);
      expect(listResultViolations(page)).toEqual([]);
      for (const item of page.items) {
        expect(Object.keys(item).sort()).toEqual([
          "endDate",
          "id",
          "issueCount",
          "startDate",
          "status",
          "title",
        ]);
        seen.push(item.id as string);
      }
      cursor = page.pageInfo.nextCursor;
    } while (cursor);

    expect(seen).toEqual(["S_1", "S_2", "S_3", "S_4", "S_5"]);
  });

  it("filters by status before paging, so a page is never padded with other states", async () => {
    repo = fakeSprintRepository([
      sprint(1, "completed"),
      sprint(2, "active"),
      sprint(3, "completed"),
      sprint(4, "planned"),
    ]);
    statusUpdates.unshift(
      { body: "**Sprint goal: Sprint 3**\n\nShip refunds\n\n<!-- sprint-goal:S_3 -->" },
      { body: "**Sprint goal: Sprint 1**\n\nCut p95 latency\n\n<!-- sprint-goal:S_1 -->" },
      { body: "**Sprint goal: Sprint 1**\n\nOld goal\n\n<!-- sprint-goal:S_1 -->" }
    );
    pms.value = {
      sprints: new SprintPlanningService(
        asFactory({
          createSprintRepository: () => repo,
          createIssueRepository: () => ({}),
          createStatusUpdateRepository: () => statusRepository,
        })
      ),
    };

    const page = (await executeManageSprints({
      action: "list",
      projectId: PROJECT,
      status: "completed",
      limit: 10,
      view: "detail",
    })) as ListResult<{ id: string; description: string }>;

    expect(page.items.map((s) => s.id)).toEqual(["S_1", "S_3"]);
    expect(page.view).toBe("detail");
    // The goal comes from the project's status updates (newest per sprint), never a placeholder.
    expect(page.items.map((s) => s.description)).toEqual(["Cut p95 latency", "Ship refunds"]);
    expect(page.pageInfo.hasMore).toBe(false);
  });

  it("rejects a cursor that belongs to another action instead of restarting the list", async () => {
    await expect(
      executeManageSprints({
        action: "list",
        projectId: PROJECT,
        status: "all",
        limit: 2,
        view: "summary",
        cursor: "bogus",
      })
    ).rejects.toThrow(/Invalid cursor/);
  });
});

describe("manage_sprints get_current", () => {
  it("answers 'nothing is running' with a stable code and the planned sprints to start", async () => {
    const outcome = await executeManageSprints({
      action: "get_current",
      projectId: PROJECT,
      includeIssues: false,
    });

    expect(outputOf("get_current").safeParse(outcome).success).toBe(true);
    expect(outcome).toMatchObject({ ok: false, code: "NO_ACTIVE_SPRINT" });
    expectValidNextActions(outcome);
  });
});

describe("manage_sprints add_issues / remove_issues", () => {
  it("is ok:false PARTIAL_FAILURE with one failure per issue that was not assigned", async () => {
    repo.addIssues.mockResolvedValue({
      succeeded: ["42"],
      failed: [{ issue: "43", reason: "Issue #43 not found" }],
    });

    const outcome = await executeManageSprints({
      action: "add_issues",
      projectId: PROJECT,
      sprintId: "S_1",
      issueIds: ["42", "43"],
    });

    expect(outputOf("add_issues").safeParse(outcome).success).toBe(true);
    expect(outcome).toMatchObject({
      ok: false,
      code: "PARTIAL_FAILURE",
      data: { succeeded: ["42"] },
      failures: [{ target: "43", reason: "Issue #43 not found" }],
    });
    expectValidNextActions(outcome);
  });

  it("still adds into an overcommitted sprint, with a caveat and next actions", async () => {
    repo.addIssues.mockResolvedValue({ succeeded: ["42", "43"], failed: [] });
    load.sprintLoad = vi.fn(async () => ({
      unit: "points",
      capacity: 10,
      committed: 14,
      isOvercommitted: true,
      by: 4,
    }));

    const outcome = await executeManageSprints({
      action: "add_issues",
      projectId: PROJECT,
      sprintId: "S_1",
      issueIds: ["42", "43"],
    });

    expect(load.sprintLoad).toHaveBeenCalledWith(PROJECT, "S_1", { issueNumbers: [42, 43] });
    expect(outputOf("add_issues").safeParse(outcome).success).toBe(true);
    expect(outcome).toMatchObject({
      ok: true,
      data: { succeeded: ["42", "43"] },
      state: { load: { by: 4 } },
    });
    const { state, nextActions } = outcome as {
      state: { caveats: string[] };
      nextActions: Array<{ args: { action: string } }>;
    };
    expect(state.caveats[0]).toContain("overcommitted");
    expect(nextActions.map((n) => n.args.action)).toEqual(
      expect.arrayContaining(["get_metrics", "list_items"])
    );
    expectValidNextActions(outcome);
  });

  it("judges the sprint against the capacity the caller names", async () => {
    repo.addIssues.mockResolvedValue({ succeeded: ["42", "43"], failed: [] });

    await executeManageSprints({
      action: "add_issues",
      projectId: PROJECT,
      sprintId: "S_1",
      issueIds: ["42", "43"],
      capacity: 1,
    });

    expect(load.sprintLoad).toHaveBeenCalledWith(PROJECT, "S_1", {
      issueNumbers: [42, 43],
      capacity: 1,
    });
  });

  it("adds without a caveat while the sprint fits its capacity", async () => {
    repo.addIssues.mockResolvedValue({ succeeded: ["42"], failed: [] });
    const outcome = await executeManageSprints({
      action: "add_issues",
      projectId: PROJECT,
      sprintId: "S_1",
      issueIds: ["42"],
    });
    expect(outcome).toMatchObject({ ok: true });
    expect(outcome).not.toHaveProperty("state");
  });

  it("is ok:true when every issue was removed", async () => {
    repo.removeIssues.mockResolvedValue({ succeeded: ["42", "43"], failed: [] });

    const outcome = await executeManageSprints({
      action: "remove_issues",
      projectId: PROJECT,
      sprintId: "S_1",
      issueIds: ["42", "43"],
    });

    expect(outcome).toMatchObject({ ok: true, data: { succeeded: ["42", "43"] } });
    expect(outcome).not.toHaveProperty("failures");
  });
});

describe("manage_sprints create", () => {
  it("reports a sprint that exists but could not take every issue as PARTIAL_FAILURE with a retry call", async () => {
    repo.addIssues.mockResolvedValue({
      succeeded: ["42"],
      failed: [{ issue: "43", reason: "Issue #43 not found" }],
    });

    const outcome = await executeManageSprints({
      action: "create",
      projectId: PROJECT,
      title: "Sprint 9",
      startDate: "2026-02-01",
      endDate: "2026-02-14",
      issueIds: ["42", "43"],
    });

    expect(outputOf("create").safeParse(outcome).success).toBe(true);
    expect(outcome).toMatchObject({
      ok: false,
      code: "PARTIAL_FAILURE",
      data: { id: "S_9" },
      failures: [{ target: "43" }],
    });
    expect(outcome).not.toHaveProperty("data.failedIssues");
    const [retry] = (outcome as { nextActions: Array<{ args: Record<string, unknown> }> })
      .nextActions;
    expect(retry.args).toMatchObject({ action: "add_issues", sprintId: "S_9", issueIds: ["43"] });
    expectValidNextActions(outcome);
  });

  it("is ok:true with a get_metrics follow-up when the sprint is created cleanly", async () => {
    const outcome = await executeManageSprints({
      action: "create",
      projectId: PROJECT,
      title: "Sprint 9",
      startDate: "2026-02-01",
      endDate: "2026-02-14",
    });

    expect(outcome).toMatchObject({ ok: true, data: { id: "S_9", title: "Sprint 9" } });
    expectValidNextActions(outcome);
  });
});

describe("manage_sprints update", () => {
  it("refuses an update that changes nothing instead of calling GitHub", async () => {
    const outcome = await executeManageSprints({
      action: "update",
      projectId: PROJECT,
      sprintId: "S_1",
    });

    expect(outcome).toMatchObject({ ok: false, code: "NO_CHANGES" });
    expect(repo.update).not.toHaveBeenCalled();
  });
});

describe("manage_sprints goals", () => {
  it("plan with goals, then get_current shows them", async () => {
    repo.create.mockResolvedValueOnce({ ...sprint(9, "active"), title: "Launch" });
    repo.findCurrent.mockResolvedValueOnce({ ...sprint(9, "active"), title: "Launch" });

    await executeManageSprints({
      action: "plan",
      projectId: PROJECT,
      sprint: {
        title: "Launch",
        startDate: "2026-01-01",
        endDate: "2026-01-14",
        goals: ["Ship checkout", "Fix login"],
      },
    });
    const current = await executeManageSprints({
      action: "get_current",
      projectId: PROJECT,
      includeIssues: false,
    });

    expect(current).toMatchObject({ ok: true, data: { description: "Ship checkout\nFix login" } });
  });

  it("update.description saves the goal instead of failing, and the sprint reads it back", async () => {
    const outcome = await executeManageSprints({
      action: "update",
      projectId: PROJECT,
      sprintId: "S_1",
      description: "New goal",
    });

    expect(outcome).toMatchObject({ ok: true, data: { description: "New goal" } });
    expect(repo.update).not.toHaveBeenCalled();
    expect(outputOf("update").safeParse(outcome).success).toBe(true);
  });

  it("is ok:false GOAL_NOT_SAVED with a retry call when the goal could not be written", async () => {
    failWrites = true;

    const outcome = await executeManageSprints({
      action: "update",
      projectId: PROJECT,
      sprintId: "S_1",
      description: "New goal",
    });

    expect(outcome).toMatchObject({
      ok: false,
      code: "GOAL_NOT_SAVED",
      failures: [{ target: "goal", reason: expect.stringContaining("not accessible") }],
    });
    expectValidNextActions(outcome);
  });

  it("create reports a goal that could not be stored as PARTIAL_FAILURE, not a clean create", async () => {
    failWrites = true;

    const outcome = await executeManageSprints({
      action: "create",
      projectId: PROJECT,
      title: "Launch",
      description: "Ship it",
      startDate: "2026-01-01",
      endDate: "2026-01-14",
    });

    expect(outcome).toMatchObject({ ok: false, code: "PARTIAL_FAILURE" });
    expect((outcome as { failures: Array<{ target: string }> }).failures[0]?.target).toBe("goal");
    expectValidNextActions(outcome);
  });
});

describe("manage_sprints repository scope", () => {
  const scope = { owner: "other-org", repo: "other-repo" };

  it.each([
    ["get_current", { action: "get_current", projectId: PROJECT, includeIssues: false }],
    ["update", { action: "update", projectId: PROJECT, sprintId: "S_1", title: "Renamed" }],
    ["list", { action: "list", projectId: PROJECT }],
    ["get_metrics", { action: "get_metrics", projectId: PROJECT, sprintId: "S_1" }],
    ["delete", { action: "delete", projectId: PROJECT, sprintId: "S_1", dryRun: true }],
    ["list_items", { action: "list_items", projectId: PROJECT, sprintId: "S_1" }],
  ])("%s runs against the repository named by owner/repo", async (_name, args) => {
    repo.findCurrent.mockResolvedValue(sprint(1, "active"));

    await executeManageSprints({ ...args, ...scope } as never);

    expect(pms.scopes).toContainEqual(scope);
  });

  it("keeps the repository in the calls it recommends next", async () => {
    repo.findCurrent.mockResolvedValue(sprint(1, "active"));

    const outcome = await executeManageSprints({
      action: "get_current",
      projectId: PROJECT,
      includeIssues: false,
      ...scope,
    });

    const [next] = (outcome as { nextActions: Array<{ args: unknown }> }).nextActions;
    expect(next?.args).toMatchObject(scope);
  });
});

describe("manage_sprints delete", () => {
  it("previews what a delete would clear and leaves the sprint alone", async () => {
    const outcome = await executeManageSprints({
      action: "delete",
      projectId: PROJECT,
      sprintId: "S_1",
      dryRun: true,
    });

    expect(outputOf("delete").safeParse(outcome).success).toBe(true);
    expect(outcome).toMatchObject({
      ok: true,
      data: { deleted: false, dryRun: true, assignedItems: 3, openItems: 2 },
    });
    expect(repo.delete).not.toHaveBeenCalled();
    expectValidNextActions(outcome);
  });

  it("does not delete without confirm: true", async () => {
    const outcome = await executeManageSprints({
      action: "delete",
      projectId: PROJECT,
      sprintId: "S_1",
    });

    expect(outcome).toMatchObject({ ok: false, code: "CONFIRMATION_REQUIRED" });
    expect(repo.delete).not.toHaveBeenCalled();
    expectValidNextActions(outcome);
  });

  it("deletes a confirmed sprint and reports what it cleared", async () => {
    const outcome = await executeManageSprints({
      action: "delete",
      projectId: PROJECT,
      sprintId: "S_1",
      confirm: true,
    });

    expect(outcome).toMatchObject({ ok: true, data: { deleted: true, assignedItems: 3 } });
    expect(repo.delete).toHaveBeenCalledWith("S_1", PROJECT);
  });

  it("fails for an unknown sprint rather than reporting success", async () => {
    await expect(
      executeManageSprints({
        action: "delete",
        projectId: PROJECT,
        sprintId: "nope",
        confirm: true,
      })
    ).resolves.toMatchObject({ ok: false, code: "SPRINT_NOT_FOUND" });
    expect(repo.delete).not.toHaveBeenCalled();
  });
});

describe("manage_sprints list_items", () => {
  it("pages through a sprint's items exactly once", async () => {
    const seen: number[] = [];
    let cursor: string | undefined;
    do {
      const page = (await executeManageSprints({
        action: "list_items",
        projectId: PROJECT,
        sprintId: "S_1",
        limit: 2,
        view: "summary",
        cursor,
      })) as ListResult<{ issueNumber: number; state: string }>;
      expect(listResultViolations(page)).toEqual([]);
      seen.push(...page.items.map((i) => i.issueNumber));
      cursor = page.pageInfo.nextCursor;
    } while (cursor);

    expect(seen).toEqual([1, 2, 3]);
  });
});

describe("manage_sprints assign_items", () => {
  it("names every project item that could not be assigned instead of claiming success", async () => {
    fieldValues.setFieldValue
      .mockResolvedValueOnce({ success: true })
      .mockRejectedValueOnce(new Error("item archived"));

    const outcome = await executeManageSprints({
      action: "assign_items",
      projectId: PROJECT,
      sprintId: "iter-1",
      itemIds: ["PVTI_a", "PVTI_b"],
    });

    expect(outputOf("assign_items").safeParse(outcome).success).toBe(true);
    expect(outcome).toMatchObject({
      ok: false,
      code: "PARTIAL_FAILURE",
      data: { succeeded: ["PVTI_a"] },
      failures: [{ target: "PVTI_b", reason: "item archived" }],
    });
    expectValidNextActions(outcome);
  });

  it("judges the sprint against the capacity the caller names", async () => {
    fieldValues.setFieldValue.mockResolvedValue({ success: true });

    await executeManageSprints({
      action: "assign_items",
      projectId: PROJECT,
      sprintId: "iter-1",
      itemIds: ["PVTI_a"],
      capacity: 3,
    });

    expect(load.sprintLoad).toHaveBeenCalledWith(PROJECT, "iter-1", {
      itemIds: ["PVTI_a"],
      capacity: 3,
    });
  });
});

describe("manage_sprints on an unknown sprint", () => {
  const unknown = { projectId: PROJECT, sprintId: "0a1b2c3d" };
  /** The repository refuses an unknown sprint id in every method that is keyed by it. */
  const missing = () => new ResourceNotFoundError(ResourceType.SPRINT, unknown.sprintId);

  beforeEach(() => {
    repo.update.mockRejectedValue(missing());
    repo.addIssues.mockRejectedValue(missing());
    repo.removeIssues.mockRejectedValue(missing());
    repo.getSprintItems.mockRejectedValue(missing());
  });

  it.each([
    ["get_metrics", { action: "get_metrics" }],
    ["update", { action: "update", title: "Renamed" }],
    ["add_issues", { action: "add_issues", issueIds: ["42"] }],
    ["remove_issues", { action: "remove_issues", issueIds: ["42"] }],
    ["delete", { action: "delete", confirm: true }],
    ["list_items", { action: "list_items" }],
    ["assign_items", { action: "assign_items", itemIds: ["PVTI_a"] }],
  ])(
    "%s answers SPRINT_NOT_FOUND with a hint and the call that lists the sprints",
    async (_name, args) => {
      const outcome = await executeManageSprints({ ...unknown, ...args } as never);

      expect(outcome).toMatchObject({
        ok: false,
        code: "SPRINT_NOT_FOUND",
        state: { hint: expect.stringContaining(unknown.sprintId) },
        nextActions: [{ tool: "manage_sprints", args: { action: "list", projectId: PROJECT } }],
      });
      expectValidNextActions(outcome);
      expect(fieldValues.setFieldValue).not.toHaveBeenCalled();
      expect(repo.delete).not.toHaveBeenCalled();
    }
  );

  it("keeps the repository in the call that lists the sprints", async () => {
    const scope = { owner: "other-org", repo: "other-repo" };

    const outcome = await executeManageSprints({
      action: "get_metrics",
      ...unknown,
      ...scope,
    } as never);

    expect(outcome).toMatchObject({ nextActions: [{ args: { action: "list", ...scope } }] });
  });

  it("leaves an unknown project to the dispatcher instead of blaming the sprint", async () => {
    repo.findById.mockRejectedValue(new ResourceNotFoundError(ResourceType.PROJECT, "PVT_gone"));

    await expect(
      executeManageSprints({ action: "get_metrics", ...unknown } as never)
    ).rejects.toThrow(/project with ID PVT_gone not found/);
  });
});

describe("manage_sprints find_by_date", () => {
  it("is ok:false NO_ITERATION_FOR_DATE when no iteration covers the date", async () => {
    const outcome = await executeManageSprints({
      action: "find_by_date",
      projectId: PROJECT,
      date: "2020-01-01",
    });

    expect(outcome).toMatchObject({ ok: false, code: "NO_ITERATION_FOR_DATE" });
    expectValidNextActions(outcome);
  });
});

describe("manage_sprints input guard", () => {
  it("rejects an issue that is not a number, naming the expected format", () => {
    const message = explainInvalidCall(manageSprintsTool, {
      action: "add_issues",
      projectId: PROJECT,
      sprintId: "S_1",
      issueIds: ["issue-42"],
    });

    expect(message).toMatch(/issue number as a digit string/);
  });

  it("accepts a missing projectId (the server default fills it) and rejects an unknown parameter", () => {
    expect(explainInvalidCall(manageSprintsTool, { action: "list" })).toBeUndefined();
    expect(
      explainInvalidCall(manageSprintsTool, {
        action: "list",
        projectId: PROJECT,
        iterationId: "x",
      })
    ).toMatch(/Unknown parameter 'iterationId'/);
  });

  it("no longer accepts the retired manage_iterations action names", () => {
    expect(
      explainInvalidCall(manageSprintsTool, { action: "get_by_date", projectId: PROJECT })
    ).toBeDefined();
  });
});
