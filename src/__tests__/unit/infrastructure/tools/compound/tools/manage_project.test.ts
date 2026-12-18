import { beforeEach, describe, expect, it, vi } from "vitest";
import { type ListResult, listResultViolations } from "../../../../../../domain/contract";
import { GitHubApiError } from "../../../../../../domain/errors";
import { ResourceStatus, ResourceType } from "../../../../../../domain/resource-types";
import type { CustomField, Project, ProjectItem } from "../../../../../../domain/types";
import { clearBoardFieldMaps } from "../../../../../../infrastructure/agent/BoardGateway";
import { explainInvalidCall } from "../../../../../../infrastructure/tools/compound/shared/spec";
import { executeManageProject } from "../../../../../../infrastructure/tools/compound/tools/manage_project/executor";
import { manageProjectTool } from "../../../../../../infrastructure/tools/compound/tools/manage_project/schema";
import { FieldValueService } from "../../../../../../services/FieldValueService";
import { ProjectLinkingService } from "../../../../../../services/ProjectLinkingService";
import { ProjectStatusService } from "../../../../../../services/ProjectStatusService";
import { ProjectTemplateService } from "../../../../../../services/ProjectTemplateService";
import { asFactory } from "../../../../../helpers/mockTypes";
import { outputViolations } from "../../../../../helpers/outputContract";

const pms = vi.hoisted(() => ({
  projects: undefined as unknown,
  templates: undefined as unknown,
  linking: undefined as unknown,
  fieldValues: undefined as unknown,
}));
vi.mock(
  "../../../../../../infrastructure/tools/compound/shared/services",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../../../../../infrastructure/tools/compound/shared/services")
    >()),
    getPMS: () => pms,
    getRepoFactory: () => factoryHolder.factory,
  })
);

const factoryHolder = vi.hoisted(() => ({ factory: undefined as unknown }));
vi.mock("../../../../../../infrastructure/tools/tool-factory", () => ({
  createGitHubFactory: () => factoryHolder.factory,
}));

const project = (number: number, extra: Partial<Project> = {}): Project => ({
  id: `PVT_${number}`,
  type: ResourceType.PROJECT,
  title: `Project ${number}`,
  description: "",
  owner: "acme",
  number,
  url: `https://github.com/orgs/acme/projects/${number}`,
  fields: [],
  closed: false,
  status: ResourceStatus.ACTIVE,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  ...extra,
});

const projects = [1, 2, 3, 4, 5].map((n) => project(n));

const item = (n: number): ProjectItem => ({
  id: `PVTI_${n}`,
  contentId: `I_${n}`,
  title: `Task ${n}`,
  contentType: ResourceType.ISSUE,
  projectId: "PVT_1",
  fieldValues: { PVTSSF_1: "Todo" },
  fieldValuesByName: { Status: "Todo" },
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
});
const items = [1, 2, 3].map(item);

const fields: CustomField[] = [
  { id: "PVTF_1", name: "Estimate", type: "number" },
  {
    id: "PVTSSF_1",
    name: "Status",
    type: "single_select",
    options: [{ id: "o1", name: "Todo" }],
  },
];

/** Cursor = index of the last node returned; the fake serves `all` in pages. */
const connection = <T>(all: T[], limit: number, after?: string) => {
  const start = after === undefined ? 0 : Number(after) + 1;
  const nodes = all.slice(start, start + limit);
  const last = start + nodes.length - 1;
  return {
    nodes,
    pageInfo: {
      hasNextPage: last < all.length - 1,
      endCursor: nodes.length > 0 ? String(last) : null,
    },
    totalCount: all.length,
  };
};

describe("manage_project", () => {
  const projectRepo = {
    findPage: vi.fn(),
    findById: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    createView: vi.fn(),
    deleteView: vi.fn(),
    listFields: vi.fn(),
  };
  const linkingRepo = {
    listItemsPage: vi.fn(),
    linkRepository: vi.fn(),
    listTeams: vi.fn(),
    removeItem: vi.fn(),
    unlinkRepository: vi.fn(),
    unlinkTeam: vi.fn(),
  };
  const templateRepo = {
    listOrganizationTemplates: vi.fn(),
    markAsTemplate: vi.fn(),
    unmarkAsTemplate: vi.fn(),
    copyFromTemplate: vi.fn(),
  };
  const fieldValueRepo = { setValue: vi.fn() };
  const graphql = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    clearBoardFieldMaps();
    // The board's field list (read for the `Status Entered At` stamp) and every field write.
    graphql.mockImplementation(async (query: string) =>
      query.includes("updateProjectV2ItemFieldValue")
        ? {}
        : { node: { fields: { nodes: [{ id: "PVTF_entered", name: "Status Entered At" }] } } }
    );
    projectRepo.findPage.mockImplementation(async (o: { limit: number; after?: string }) =>
      connection(projects, o.limit, o.after)
    );
    projectRepo.findById.mockImplementation(
      async (id: string) => projects.find((p) => p.id === id) ?? null
    );
    projectRepo.update.mockImplementation(async (id: string, patch: Partial<Project>) => ({
      ...project(Number(id.replace("PVT_", ""))),
      ...patch,
    }));
    projectRepo.createView.mockImplementation(async (_p: string, name: string, layout: string) => ({
      id: "PVTV_1",
      name,
      layout,
    }));
    projectRepo.listFields.mockResolvedValue(fields);
    linkingRepo.listItemsPage.mockImplementation(
      async (_id: string, o: { limit: number; after?: string }) =>
        connection(items, o.limit, o.after)
    );
    linkingRepo.linkRepository.mockImplementation(
      async (_p: string, owner: string, repo: string) => ({
        id: "R_1",
        name: repo,
        nameWithOwner: `${owner}/${repo}`,
        url: "https://github.com/acme/app",
        description: null,
      })
    );
    templateRepo.listOrganizationTemplates.mockResolvedValue({
      templates: [],
      pageInfo: { hasNextPage: false, endCursor: null },
    });
    fieldValueRepo.setValue.mockResolvedValue("Status");

    const factory = asFactory({
      createProjectRepository: () => projectRepo,
      createProjectLinkingRepository: () => linkingRepo,
      createProjectTemplateRepository: () => templateRepo,
      createFieldValueRepository: () => fieldValueRepo,
      graphql,
      getConfig: () => ({ owner: "acme", repo: "app" }),
    });
    pms.projects = new ProjectStatusService(factory);
    pms.templates = new ProjectTemplateService(factory);
    pms.linking = new ProjectLinkingService(factory);
    pms.fieldValues = new FieldValueService(factory);
    factoryHolder.factory = factory;
  });

  describe("lists", () => {
    it("list pages through every project once and reports the total only when the state does not filter", async () => {
      const seen: number[] = [];
      let cursor: string | undefined;
      let firstTotal: number | undefined;
      do {
        const page = (await executeManageProject({
          action: "list",
          status: "all",
          limit: 2,
          view: "summary",
          cursor,
        })) as ListResult<Record<string, unknown>>;
        expect(listResultViolations(page)).toEqual([]);
        if (cursor === undefined) firstTotal = page.total;
        for (const entry of page.items) {
          expect(Object.keys(entry).sort()).toEqual(["id", "number", "status", "title", "url"]);
          seen.push(entry.number as number);
        }
        cursor = page.pageInfo.nextCursor;
      } while (cursor);

      expect(seen).toEqual([1, 2, 3, 4, 5]);
      expect(firstTotal).toBe(5);
    });

    it("list with a state filter does not claim a total that is not the number of matches", async () => {
      const page = (await executeManageProject({
        action: "list",
        status: "active",
        limit: 2,
        view: "summary",
      })) as ListResult<unknown>;

      expect(page.total).toBeUndefined();
      expect(listResultViolations(page)).toEqual([]);
    });

    it("list_items pages through every item once; the summary names the fields, the detail view carries everything", async () => {
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = (await executeManageProject({
          action: "list_items",
          projectId: "PVT_1",
          limit: 2,
          view: "summary",
          cursor,
        })) as ListResult<{ id: string; fields?: Record<string, unknown> }>;
        expect(listResultViolations(page)).toEqual([]);
        for (const entry of page.items) {
          expect(entry.fields).toEqual({ Status: "Todo" });
          seen.push(entry.id);
        }
        cursor = page.pageInfo.nextCursor;
      } while (cursor);
      expect(seen).toEqual(["PVTI_1", "PVTI_2", "PVTI_3"]);

      const detail = (await executeManageProject({
        action: "list_items",
        projectId: "PVT_1",
        limit: 100,
        view: "detail",
      })) as ListResult<ProjectItem>;
      expect(detail.items[0].fieldValues).toEqual({ PVTSSF_1: "Todo" });
    });

    it("every detail view conforms to the published output schema when each domain field is set", async () => {
      linkingRepo.listItemsPage.mockResolvedValue(
        connection([{ ...item(1), fieldValuesByName: { Status: "Todo", Estimate: 3 } }], 10)
      );
      projectRepo.findPage.mockResolvedValue(
        connection([project(1, { views: [{ id: "PVTV_1", name: "Board", layout: "board" }] })], 10)
      );
      for (const args of [
        { action: "list_items", projectId: "PVT_1", limit: 10, view: "detail" },
        { action: "list", status: "all", limit: 10, view: "detail" },
        { action: "list_fields", projectId: "PVT_1", view: "detail" },
      ] as const) {
        const result = await executeManageProject(args);
        expect(
          await outputViolations("manage_project", JSON.parse(JSON.stringify(result)))
        ).toEqual([]);
      }
    });

    it("list_items detail carries the by-name values as `fields`, like the summary", async () => {
      const detail = (await executeManageProject({
        action: "list_items",
        projectId: "PVT_1",
        limit: 1,
        view: "detail",
      })) as ListResult<Record<string, unknown>>;
      expect(detail.items[0]).toEqual({
        id: "PVTI_1",
        contentId: "I_1",
        contentType: ResourceType.ISSUE,
        title: "Task 1",
        fields: { Status: "Todo" },
        projectId: "PVT_1",
        fieldValues: { PVTSSF_1: "Todo" },
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      });
    });

    it("list_linked_teams on a user-owned project is a VALIDATION_FAILED refusal, not an empty list", async () => {
      linkingRepo.listTeams.mockRejectedValue(
        new GitHubApiError(
          "Validation error: the owner of project PVT_1 is 'octocat', not an organization.",
          422,
          "VALIDATION_FAILED",
          undefined,
          { reason: "OWNER_NOT_ORGANIZATION", login: "octocat" }
        )
      );
      expect(
        await executeManageProject({
          action: "list_linked_teams",
          projectId: "PVT_1",
          limit: 20,
          view: "summary",
        })
      ).toMatchObject({
        ok: false,
        code: "VALIDATION_FAILED",
        state: { hint: expect.stringContaining("organization") },
      });
    });

    it("list_fields returns the complete list, with options only in the detail view", async () => {
      const summary = (await executeManageProject({
        action: "list_fields",
        projectId: "PVT_1",
        view: "summary",
      })) as ListResult<Record<string, unknown>>;
      const detail = (await executeManageProject({
        action: "list_fields",
        projectId: "PVT_1",
        view: "detail",
      })) as ListResult<CustomField>;

      expect(summary.truncated).toBe(false);
      expect(summary.total).toBe(2);
      expect(summary.items[1]).toEqual({ id: "PVTSSF_1", name: "Status", type: "single_select" });
      expect(detail.items[1].options).toEqual([{ id: "o1", name: "Todo" }]);
    });

    it("list_templates defaults to the configured owner", async () => {
      await executeManageProject({
        action: "list_templates",
        limit: 20,
        view: "summary",
      });

      expect(templateRepo.listOrganizationTemplates).toHaveBeenCalledWith({
        org: "acme",
        first: 20,
        after: undefined,
      });
    });

    it("filter_items says honestly that a filtered page can be empty while more pages exist", async () => {
      const node = (n: number, status: string) => ({
        id: `PVTI_${n}`,
        content: {
          __typename: "Issue",
          id: `I_${n}`,
          title: `Task ${n}`,
          state: "OPEN",
          labels: { nodes: [] },
          assignees: { nodes: [] },
        },
        fieldValues: { nodes: [{ name: status, field: { name: "Status" } }] },
      });
      const searchRepo = {
        listProjectItems: vi.fn(async (_id: string, _first: number, after?: string) =>
          after === undefined
            ? {
                totalCount: 3,
                items: [node(1, "Todo"), node(2, "Todo")],
                pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
              }
            : {
                totalCount: 3,
                items: [node(3, "Done")],
                pageInfo: { hasNextPage: false, endCursor: "cursor-2" },
              }
        ),
      };
      factoryHolder.factory = { createProjectSearchRepository: () => searchRepo };

      const first = (await executeManageProject({
        action: "filter_items",
        projectId: "PVT_1",
        filter: { status: "Done" },
        limit: 2,
        view: "summary",
      })) as ListResult<{ id: string }>;

      expect(first.items).toEqual([]);
      expect(first.pageInfo.hasMore).toBe(true);
      expect(first.total).toBeUndefined();
      const cursor = first.pageInfo.nextCursor;
      expect(cursor).toBeDefined();

      const second = (await executeManageProject({
        action: "filter_items",
        projectId: "PVT_1",
        filter: { status: "Done" },
        limit: 2,
        view: "summary",
        cursor,
      })) as ListResult<{ id: string }>;

      expect(second.items.map((i) => i.id)).toEqual(["PVTI_3"]);
      expect(second.pageInfo.hasMore).toBe(false);
      expect(searchRepo.listProjectItems).toHaveBeenLastCalledWith("PVT_1", 2, "cursor-1");
    });
  });

  describe("template flag refusals", () => {
    const unprocessable = new GitHubApiError(
      "GitHub GraphQL error while executing GraphQL query [UNPROCESSABLE] at markProjectV2AsTemplate: Only projects owned by an Organization can be marked as a template.",
      422,
      "VALIDATION_FAILED"
    );

    it.each([
      ["mark_as_template", "markAsTemplate"],
      ["unmark_as_template", "unmarkAsTemplate"],
    ] as const)(
      "%s on a user-owned project is a typed refusal, not an internal error",
      async (action, method) => {
        templateRepo[method].mockRejectedValue(unprocessable);

        const outcome = await executeManageProject({ action, projectId: "PVT_1" });

        expect(outcome).toMatchObject({
          ok: false,
          code: "VALIDATION_FAILED",
          state: { message: expect.stringContaining("Organization"), hint: expect.any(String) },
        });
      }
    );

    it("mark_as_template on an unknown project id is NOT_FOUND with a hint", async () => {
      templateRepo.markAsTemplate.mockRejectedValue(
        new GitHubApiError(
          "Resource not found: Could not resolve to a node",
          undefined,
          "NOT_FOUND"
        )
      );

      expect(
        await executeManageProject({ action: "mark_as_template", projectId: "PVT_404" })
      ).toMatchObject({ ok: false, code: "NOT_FOUND", state: { hint: expect.any(String) } });
    });

    const notAnOrganization = new GitHubApiError(
      "Validation error: 'octocat' is not an organization.",
      422,
      "VALIDATION_FAILED",
      undefined,
      { reason: "OWNER_NOT_ORGANIZATION", login: "octocat" }
    );

    it("list_templates for a user owner refuses with a hint naming the owner", async () => {
      templateRepo.listOrganizationTemplates.mockRejectedValue(notAnOrganization);

      expect(
        await executeManageProject({
          action: "list_templates",
          org: "octocat",
          limit: 20,
          view: "summary",
        })
      ).toMatchObject({
        ok: false,
        code: "VALIDATION_FAILED",
        state: { hint: expect.stringContaining('"octocat"') },
      });
    });

    it("copy_from_template to a user owner refuses with a hint naming the owner", async () => {
      templateRepo.copyFromTemplate.mockRejectedValue(notAnOrganization);

      expect(
        await executeManageProject({
          action: "copy_from_template",
          projectId: "PVT_1",
          targetOwner: "octocat",
          title: "Copy",
          includeDraftIssues: false,
        })
      ).toMatchObject({
        ok: false,
        code: "VALIDATION_FAILED",
        state: { hint: expect.stringContaining('"octocat"') },
      });
    });

    it("copy_from_template of an unknown project id is not the owner refusal", async () => {
      templateRepo.copyFromTemplate.mockRejectedValue(
        new GitHubApiError("Could not resolve to a node", undefined, "NOT_FOUND")
      );

      await expect(
        executeManageProject({
          action: "copy_from_template",
          projectId: "PVT_404",
          targetOwner: "acme",
          title: "Copy",
          includeDraftIssues: false,
        })
      ).rejects.toThrow();
    });

    it("a failure that is not a refusal still surfaces as an error", async () => {
      templateRepo.markAsTemplate.mockRejectedValue(new Error("socket hang up"));

      await expect(
        executeManageProject({ action: "mark_as_template", projectId: "PVT_1" })
      ).rejects.toThrow(/socket hang up/);
    });
  });

  describe("mutations", () => {
    it("delete with dryRun reports the item count, deletes nothing and recommends the real delete", async () => {
      const outcome = (await executeManageProject({
        action: "delete",
        projectId: "PVT_1",
        dryRun: true,
      })) as {
        ok: boolean;
        data: { dryRun: boolean; itemCount: number };
        nextActions: Array<{ args: unknown; effect: string }>;
      };

      expect(outcome.ok).toBe(true);
      expect(outcome.data).toMatchObject({ dryRun: true, itemCount: 3 });
      expect(projectRepo.delete).not.toHaveBeenCalled();
      expect(outcome.nextActions[0].effect).toBe("destructive");
      expect(manageProjectTool.schema.safeParse(outcome.nextActions[0].args).success).toBe(true);
    });

    it("delete of a project that does not exist is refused by the dry run too", async () => {
      await expect(
        executeManageProject({ action: "delete", projectId: "PVT_404", dryRun: true })
      ).rejects.toThrow(/PVT_404/);
      expect(projectRepo.delete).not.toHaveBeenCalled();
    });

    it("update with nothing to change is a refusal and writes nothing; update never changes the state", async () => {
      expect(await executeManageProject({ action: "update", projectId: "PVT_1" })).toMatchObject({
        ok: false,
        code: "NOTHING_TO_UPDATE",
      });
      expect(projectRepo.update).not.toHaveBeenCalled();

      await executeManageProject({ action: "update", projectId: "PVT_1", title: "Renamed" });
      expect(projectRepo.update.mock.calls[0][1]).not.toHaveProperty("status");
    });

    it("close and reopen are explicit state changes", async () => {
      await executeManageProject({ action: "close", projectId: "PVT_1" });
      await executeManageProject({ action: "reopen", projectId: "PVT_1" });

      expect(projectRepo.update.mock.calls.map((c) => c[1].status)).toEqual([
        ResourceStatus.CLOSED,
        ResourceStatus.ACTIVE,
      ]);
    });

    it("create_view defaults to the table layout", async () => {
      const outcome = (await executeManageProject({
        action: "create_view",
        projectId: "PVT_1",
        name: "Pool",
      })) as { data: { layout: string } };

      expect(projectRepo.createView).toHaveBeenCalledWith("PVT_1", "Pool", "table");
      expect(outcome.data.layout).toBe("table");
    });

    it("set_field_value recommends reading the value back, and the call is valid", async () => {
      const outcome = (await executeManageProject({
        action: "set_field_value",
        projectId: "PVT_1",
        itemId: "PVTI_1",
        fieldId: "PVTSSF_1",
        value: "Done",
      })) as { ok: boolean; nextActions: Array<{ args: unknown; effect: string }> };

      expect(outcome.ok).toBe(true);
      // Moving a status by hand is a transition: it is stamped.
      const stamped = graphql.mock.calls.some(
        ([query, vars]) =>
          String(query).includes("updateProjectV2ItemFieldValue") && vars.f0 === "PVTF_entered"
      );
      expect(stamped).toBe(true);
      expect(outcome.nextActions[0].effect).toBe("read");
      expect(manageProjectTool.schema.safeParse(outcome.nextActions[0].args).success).toBe(true);
    });

    it("link_to_repo defaults to the configured repository", async () => {
      const outcome = (await executeManageProject({
        action: "link_to_repo",
        projectId: "PVT_1",
      })) as { data: { nameWithOwner: string } };

      expect(linkingRepo.linkRepository).toHaveBeenCalledWith("PVT_1", "acme", "app");
      expect(outcome.data.nameWithOwner).toBe("acme/app");
    });
  });

  describe("dryRun on destructive actions", () => {
    it("previews delete_view, remove_item, unlink_from_repo and unlink_from_team without writing", async () => {
      const calls = [
        { action: "delete_view", projectId: "PVT_1", viewId: "PVTV_1", dryRun: true },
        { action: "remove_item", projectId: "PVT_1", itemId: "PVTI_1", dryRun: true },
        { action: "unlink_from_repo", projectId: "PVT_1", dryRun: true },
        {
          action: "unlink_from_team",
          projectId: "PVT_1",
          org: "acme",
          teamSlug: "core",
          dryRun: true,
        },
      ];

      for (const call of calls) {
        const out = (await executeManageProject(manageProjectTool.schema.parse(call))) as {
          ok: boolean;
          data: { dryRun?: boolean };
        };
        expect(out.ok, call.action).toBe(true);
        expect(out.data.dryRun, call.action).toBe(true);
      }

      expect(projectRepo.deleteView).not.toHaveBeenCalled();
      expect(linkingRepo.removeItem).not.toHaveBeenCalled();
      expect(linkingRepo.unlinkRepository).not.toHaveBeenCalled();
      expect(linkingRepo.unlinkTeam).not.toHaveBeenCalled();
    });

    it("still removes the item when dryRun is not set", async () => {
      await executeManageProject(
        manageProjectTool.schema.parse({
          action: "remove_item",
          projectId: "PVT_1",
          itemId: "PVTI_1",
        })
      );
      expect(linkingRepo.removeItem).toHaveBeenCalledWith("PVT_1", "PVTI_1");
    });
  });

  describe("input contract", () => {
    it("agent field setup lives in agent_manage only: manage_project no longer has it", () => {
      expect(
        manageProjectTool.schema.safeParse({ action: "setup_agent_fields", projectId: "PVT_1" })
          .success
      ).toBe(false);
    });

    it("update no longer accepts the closed/status/shortDescription spellings; the message names the valid ones", () => {
      const message = explainInvalidCall(manageProjectTool, {
        action: "update",
        projectId: "PVT_1",
        closed: true,
      });

      expect(message).toContain("Unknown parameter 'closed'");
      expect(message).toContain("visibility");
    });

    it("requires the per-action parameters", () => {
      expect(
        explainInvalidCall(manageProjectTool, { action: "add_item", projectId: "PVT_1" })
      ).toContain("Missing required parameter 'contentId'");
    });

    it("set_collaborators needs at least one collaborator", () => {
      expect(
        manageProjectTool.schema.safeParse({
          action: "set_collaborators",
          projectId: "PVT_1",
          collaborators: [],
        }).success
      ).toBe(false);
    });
  });
});
