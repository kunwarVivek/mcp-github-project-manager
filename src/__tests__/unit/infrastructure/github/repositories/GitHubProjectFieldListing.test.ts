import { Octokit } from "@octokit/rest";
import { beforeEach, describe, expect, it, type Mocked, type MockedClass, vi } from "vitest";
import { GitHubConfig } from "../../../../../infrastructure/github/GitHubConfig";
import { GitHubProjectRepository } from "../../../../../infrastructure/github/repositories/GitHubProjectRepository";

vi.mock("@octokit/rest");

/**
 * A project's fields and views are what an agent reads to learn the schema it
 * works against. Both used to come back empty from `get` and `list_fields`.
 */
describe("GitHubProjectRepository - fields and views", () => {
  const PROJECT_ID = "PVT_kwDOLhQ7gc4AOEbH";

  let repository: GitHubProjectRepository;
  let mockOctokit: Mocked<Octokit>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockOctokit = { graphql: vi.fn() } as unknown as Mocked<Octokit>;
    (Octokit as MockedClass<typeof Octokit>).mockImplementation(() => mockOctokit);
    repository = new GitHubProjectRepository(mockOctokit, new GitHubConfig("o", "r"));
  });

  const titleField = {
    __typename: "ProjectV2Field",
    id: "PVTF_title",
    name: "Title",
    dataType: "TITLE",
  };
  const estimate = {
    __typename: "ProjectV2Field",
    id: "PVTF_est",
    name: "Estimate",
    dataType: "NUMBER",
  };
  const priority = {
    __typename: "ProjectV2SingleSelectField",
    id: "PVTSSF_prio",
    name: "Priority",
    dataType: "SINGLE_SELECT",
    options: [
      { id: "o1", name: "P0", color: "RED", description: "urgent" },
      { id: "o2", name: "P1", color: "BLUE", description: "" },
    ],
  };
  const area = {
    __typename: "ProjectV2MultiSelectField",
    id: "PVTMSF_area",
    name: "Area",
    dataType: "MULTI_SELECT",
    multiSelectOptions: [{ id: "a1", name: "api", color: "GREEN", description: "" }],
  };
  const sprint = {
    __typename: "ProjectV2IterationField",
    id: "PVTIF_sprint",
    name: "Sprint",
    dataType: "ITERATION",
    configuration: {
      duration: 14,
      startDay: 1,
      iterations: [{ id: "i1", title: "S1", startDate: "2026-01-05", duration: 14 }],
    },
  };
  const view = {
    id: "PVTV_1",
    name: "Board",
    layout: "BOARD_LAYOUT",
    filter: null,
    groupByFields: { nodes: [] },
    sortByFields: { nodes: [] },
    configuration: { visibleFields: { nodes: [] } },
  };

  it("listFields returns every custom field with options and iteration config, skipping built-ins", async () => {
    mockOctokit.graphql.mockResolvedValueOnce({
      node: {
        fields: {
          nodes: [titleField, estimate, priority, area, sprint],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    });

    const fields = await repository.listFields(PROJECT_ID);

    expect(fields.map((f) => [f.name, f.type])).toEqual([
      ["Estimate", "number"],
      ["Priority", "single_select"],
      ["Area", "multi_select"],
      ["Sprint", "iteration"],
    ]);
    expect(fields[1].options?.map((o) => o.name)).toEqual(["P0", "P1"]);
    expect(fields[1].options?.[0]).toMatchObject({ id: "o1", color: "RED" });
    expect(fields[2].options?.map((o) => o.name)).toEqual(["api"]);
    expect(fields[3].config).toMatchObject({ iterationDuration: 14, iterationStart: "2026-01-05" });
  });

  it("listFields carries every iteration of the field, active and completed, into the config", async () => {
    mockOctokit.graphql.mockResolvedValueOnce({
      node: {
        fields: {
          nodes: [
            {
              ...sprint,
              configuration: {
                duration: 13,
                startDay: 4,
                iterations: [
                  { id: "i2", title: "S2", startDate: "2026-12-17", duration: 13 },
                  { id: "i3", title: "S3", startDate: "2026-12-31", duration: 13 },
                ],
                completedIterations: [
                  { id: "i1", title: "S1", startDate: "2026-12-01", duration: 14 },
                ],
              },
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    });

    const [field] = await repository.listFields(PROJECT_ID);

    expect(field.config?.iterations?.map((i) => i.id)).toEqual(["i2", "i3"]);
    expect(field.config?.completedIterations).toEqual([
      { id: "i1", title: "S1", startDate: "2026-12-01", duration: 14 },
    ]);
    expect(mockOctokit.graphql.mock.calls[0][0]).toContain("completedIterations");
  });

  it("listFields follows pagination to the last page", async () => {
    mockOctokit.graphql
      .mockResolvedValueOnce({
        node: { fields: { nodes: [estimate], pageInfo: { hasNextPage: true, endCursor: "c1" } } },
      })
      .mockResolvedValueOnce({
        node: { fields: { nodes: [priority], pageInfo: { hasNextPage: false, endCursor: null } } },
      });

    const fields = await repository.listFields(PROJECT_ID);

    expect(fields.map((f) => f.name)).toEqual(["Estimate", "Priority"]);
    expect(mockOctokit.graphql.mock.calls[1][1]).toMatchObject({ after: "c1" });
  });

  it("listFields reports an unknown project instead of an empty list", async () => {
    mockOctokit.graphql.mockResolvedValueOnce({ node: null });

    await expect(repository.listFields(PROJECT_ID)).rejects.toThrow();
  });

  it("listViews follows pagination", async () => {
    mockOctokit.graphql
      .mockResolvedValueOnce({
        node: { views: { nodes: [view], pageInfo: { hasNextPage: true, endCursor: "v1" } } },
      })
      .mockResolvedValueOnce({
        node: {
          views: {
            nodes: [{ ...view, id: "PVTV_2", name: "Table", layout: "TABLE_LAYOUT" }],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      });

    const views = await repository.listViews(PROJECT_ID);

    expect(views.map((v) => v.name)).toEqual(["Board", "Table"]);
  });

  it("findById includes the project's fields and views", async () => {
    mockOctokit.graphql.mockResolvedValueOnce({
      node: {
        id: PROJECT_ID,
        title: "P",
        shortDescription: null,
        number: 3,
        url: "https://github.com/orgs/o/projects/3",
        closed: false,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        fields: { nodes: [titleField, estimate, priority] },
        views: { nodes: [view] },
      },
    });

    const project = await repository.findById(PROJECT_ID);

    expect(project?.fields.map((f) => f.name)).toEqual(["Estimate", "Priority"]);
    expect(project?.views?.map((v) => [v.name, v.layout])).toEqual([["Board", "board"]]);
  });
});
