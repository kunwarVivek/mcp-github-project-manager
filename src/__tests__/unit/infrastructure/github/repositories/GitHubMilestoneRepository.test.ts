import { Octokit } from "@octokit/rest";
import { beforeEach, describe, expect, it, type Mock, type MockedClass, vi } from "vitest";
import type { CreateMilestone, Issue } from "../../../../../domain/types";
import { GitHubConfig } from "../../../../../infrastructure/github/GitHubConfig";
import { GitHubMilestoneRepository } from "../../../../../infrastructure/github/repositories/GitHubMilestoneRepository";
import { asOctokit, type GraphqlFn, type RestCallFn } from "../../../../helpers/mockTypes";

// Mock Octokit and GraphQL response
vi.mock("@octokit/rest");

describe("GitHubMilestoneRepository", () => {
  let repository: GitHubMilestoneRepository;
  let mockOctokit: {
    graphql: Mock<GraphqlFn>;
    rest: {
      issues: Record<
        | "createMilestone"
        | "updateMilestone"
        | "deleteMilestone"
        | "getMilestone"
        | "listMilestones",
        Mock<RestCallFn>
      >;
    };
  };
  let config: GitHubConfig;

  beforeEach(() => {
    // Clear all mocks
    vi.clearAllMocks();

    // Create mock Octokit instance with GraphQL method
    mockOctokit = {
      graphql: vi.fn<GraphqlFn>(),
      // Include required REST methods that might be used
      rest: {
        issues: {
          createMilestone: vi.fn<RestCallFn>(),
          updateMilestone: vi.fn<RestCallFn>(),
          deleteMilestone: vi.fn<RestCallFn>(),
          getMilestone: vi.fn<RestCallFn>(),
          listMilestones: vi.fn<RestCallFn>(),
        },
      },
    };

    (Octokit as MockedClass<typeof Octokit>).mockImplementation(() => asOctokit(mockOctokit));

    // Create configuration
    config = new GitHubConfig("test-owner", "test-repo");

    // Create repository instance with both octokit and config
    repository = new GitHubMilestoneRepository(asOctokit(mockOctokit), config);
  });

  describe("create", () => {
    it("should create a milestone successfully", async () => {
      // Arrange
      const milestoneData: CreateMilestone = {
        title: "Test Milestone",
        description: "Test Description",
        dueDate: "2024-03-31T00:00:00Z",
      };

      // Mock GraphQL response
      const mockRestResponse = {
        data: {
          id: 123,
          number: 1,
          title: milestoneData.title,
          description: milestoneData.description,
          due_on: milestoneData.dueDate,
          state: "open" as const,
          created_at: "2023-01-01T00:00:00Z",
          updated_at: "2023-01-01T00:00:00Z",
          open_issues: 5,
          closed_issues: 3,
          url: "https://api.github.com/repos/test-owner/test-repo/milestones/1",
          html_url: "https://github.com/test-owner/test-repo/milestone/1",
          labels_url: "https://api.github.com/repos/test-owner/test-repo/milestones/1/labels",
          node_id: "MDk6TWlsZXN0b25lMQ==",
          creator: null,
        },
        status: 201,
        url: "https://api.github.com/repos/test-owner/test-repo/milestones",
        headers: {},
      };

      mockOctokit.rest.issues.createMilestone.mockResolvedValueOnce(mockRestResponse);

      // Act
      const result = await repository.create(milestoneData);

      // Assert
      expect(result).toEqual({
        id: "MDk6TWlsZXN0b25lMQ==", // node_id from the mock response
        number: 1,
        title: milestoneData.title,
        description: milestoneData.description,
        dueDate: milestoneData.dueDate,
        status: "open",
        createdAt: "2023-01-01T00:00:00Z",
        updatedAt: "2023-01-01T00:00:00Z",
        url: `https://github.com/${config.owner}/${config.repo}/milestone/1`,
        progress: {
          percent: 37.5,
          complete: 3,
          total: 8,
        },
      });

      // Verify the REST API call was made correctly
      expect(mockOctokit.rest.issues.createMilestone).toHaveBeenCalledWith({
        owner: config.owner,
        repo: config.repo,
        title: milestoneData.title,
        description: milestoneData.description,
        due_on: milestoneData.dueDate,
        state: "open",
      });
    });

    it.each([
      ["2026-03-17", "2026-03-17T00:00:00Z"],
      ["2026-03-17T09:30:00", "2026-03-17T09:30:00Z"],
      ["2026-03-17T09:30:00.250Z", "2026-03-17T09:30:00Z"],
      ["2026-03-17T09:30:00+02:00", "2026-03-17T07:30:00Z"],
      ["2026-03-31T00:00:00Z", "2026-03-31T00:00:00Z"],
    ])("sends due date %s to GitHub as the full timestamp %s", async (dueDate, dueOn) => {
      mockOctokit.rest.issues.createMilestone.mockRejectedValueOnce(new Error("stop"));

      await expect(repository.create({ title: "T", description: "", dueDate })).rejects.toThrow();

      expect(mockOctokit.rest.issues.createMilestone).toHaveBeenCalledWith(
        expect.objectContaining({ due_on: dueOn })
      );
    });

    it("sends a date-only due date as a full timestamp on update, and no due_on when none is given", async () => {
      mockOctokit.rest.issues.updateMilestone.mockRejectedValue(new Error("stop"));

      await expect(repository.update("5", { dueDate: "2026-04-01" })).rejects.toThrow();
      await expect(repository.update("5", { title: "T" })).rejects.toThrow();

      expect(mockOctokit.rest.issues.updateMilestone).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ due_on: "2026-04-01T00:00:00Z" })
      );
      expect(mockOctokit.rest.issues.updateMilestone).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ due_on: undefined })
      );
    });

    it("should throw error if milestone creation fails", async () => {
      // Arrange
      const milestoneData: CreateMilestone = {
        title: "Test Milestone",
        description: "Test Description",
        dueDate: "2024-03-31T00:00:00Z",
      };

      mockOctokit.rest.issues.createMilestone.mockRejectedValueOnce(new Error("Creation failed"));

      // Act & Assert
      await expect(repository.create(milestoneData)).rejects.toThrow("Creation failed");
    });
  });

  describe("findById", () => {
    it("should find a milestone by id", async () => {
      // Arrange
      const mockResponse = {
        repository: {
          milestone: {
            id: "milestone-123",
            number: 1,
            title: "Test Milestone",
            description: "Test Description",
            dueOn: "2024-03-31T00:00:00Z",
            state: "OPEN",
            createdAt: "2023-01-01T00:00:00Z",
            updatedAt: "2023-01-01T00:00:00Z",
            progressPercentage: 37.5,
            open: { totalCount: 5 },
            closed: { totalCount: 3 },
          },
        },
      };

      mockOctokit.graphql.mockResolvedValueOnce(mockResponse);

      // Act
      const result = await repository.findById("1");

      // Assert
      expect(result).toEqual({
        id: "milestone-123",
        number: 1,
        title: "Test Milestone",
        description: "Test Description",
        dueDate: "2024-03-31T00:00:00Z",
        status: "open",
        createdAt: "2023-01-01T00:00:00Z",
        updatedAt: "2023-01-01T00:00:00Z",
        url: `https://github.com/${config.owner}/${config.repo}/milestone/1`,
        progress: {
          percent: 37.5,
          complete: 3,
          total: 8,
        },
      });
      // The progress counts must be selected, or GitHub never sends them (a 0/0/0 read).
      const [query] = mockOctokit.graphql.mock.calls[0];
      expect(query).toContain("issues(states: OPEN)");
      expect(query).toContain("issues(states: CLOSED)");
      expect(query).toContain("progressPercentage");
    });

    it.each([
      ["OPEN", "open"],
      ["CLOSED", "closed"],
    ])(
      "reads GitHub's %s milestone as status %s, the word the tool filters by",
      async (state, status) => {
        mockOctokit.graphql.mockResolvedValueOnce({
          repository: {
            milestone: {
              id: "milestone-9",
              number: 9,
              title: "v9",
              description: null,
              dueOn: null,
              state,
              createdAt: "2023-01-01T00:00:00Z",
              updatedAt: "2023-01-01T00:00:00Z",
              progressPercentage: 0,
              open: { totalCount: 0 },
              closed: { totalCount: 0 },
            },
          },
        });

        const result = await repository.findById("9");

        expect(result?.status).toBe(status);
      }
    );

    it("should return null if milestone not found", async () => {
      // Arrange
      const mockResponse = {
        repository: {
          milestone: null,
        },
      };

      mockOctokit.graphql.mockResolvedValueOnce(mockResponse);

      // Act
      const result = await repository.findById("1");

      // Assert
      expect(result).toBeNull();
    });
  });

  describe("getIssues", () => {
    it("should get issues for a milestone", async () => {
      // Arrange - need to mock the factory.createIssueRepository method
      const mockIssueRepository = {
        findByMilestone: vi.fn().mockImplementation(() =>
          Promise.resolve([
            {
              id: "issue-123",
              number: 42,
              title: "Test Issue",
              description: "Description",
              status: "open",
              assignees: ["user1"],
              labels: ["bug"],
              createdAt: "2023-01-01T00:00:00Z",
              updatedAt: "2023-01-01T00:00:00Z",
              url: "https://github.com/test-owner/test-repo/issues/42",
              milestoneId: "milestone-123",
            } as Issue,
          ])
        ),
      };

      // Mock the private factory field using reflection or replace it directly
      const repository = new GitHubMilestoneRepository(asOctokit(mockOctokit), config);
      Object.assign(repository, {
        factory: { createIssueRepository: () => mockIssueRepository },
      });

      // Act
      const milestoneId = "milestone-123";
      const result = await repository.getIssues(milestoneId);

      // Assert
      expect(mockIssueRepository.findByMilestone).toHaveBeenCalledWith(milestoneId);
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe("issue-123");
    });
  });

  describe("due date queries", () => {
    const restMilestone = (number: number, dueOn: string | null, state = "open") => ({
      id: number,
      number,
      title: `Milestone ${number}`,
      description: null,
      due_on: dueOn,
      state,
      created_at: "2023-01-01T00:00:00Z",
      updated_at: "2023-01-01T00:00:00Z",
      open_issues: 0,
      closed_issues: 0,
      node_id: `MI_${number}`,
    });
    const restPage = (data: unknown[]) => ({ data, status: 200, url: "", headers: {} });

    it("asks REST for due-date ordering and keeps only milestones due by the cutoff", async () => {
      mockOctokit.rest.issues.listMilestones.mockResolvedValueOnce(
        restPage([
          restMilestone(1, "2023-01-01T00:00:00Z"),
          restMilestone(2, null),
          restMilestone(3, "2030-01-01T00:00:00Z"),
        ])
      );

      const result = await repository.findByDueDate(new Date("2024-01-01T00:00:00.000Z"));

      expect(result.map((m) => m.id)).toEqual(["MI_1"]);
      expect(mockOctokit.rest.issues.listMilestones).toHaveBeenCalledWith({
        owner: config.owner,
        repo: config.repo,
        state: "all",
        sort: "due_on",
        direction: "asc",
        per_page: 100,
        page: 1,
      });
      expect(mockOctokit.graphql).not.toHaveBeenCalled();
    });

    it("reads further pages while every milestone is still due", async () => {
      const firstPage = Array.from({ length: 100 }, (_, i) =>
        restMilestone(i + 1, "2023-01-01T00:00:00Z")
      );
      mockOctokit.rest.issues.listMilestones
        .mockResolvedValueOnce(restPage(firstPage))
        .mockResolvedValueOnce(
          restPage([
            restMilestone(101, "2023-06-01T00:00:00Z"),
            restMilestone(102, "2030-01-01T00:00:00Z"),
          ])
        );

      const result = await repository.findByDueDate(new Date("2024-01-01T00:00:00.000Z"));

      expect(result).toHaveLength(101);
      expect(mockOctokit.rest.issues.listMilestones).toHaveBeenCalledTimes(2);
      expect(mockOctokit.rest.issues.listMilestones).toHaveBeenLastCalledWith(
        expect.objectContaining({ page: 2 })
      );
    });

    it("stops scanning at the first milestone due after the cutoff", async () => {
      const firstPage = [
        restMilestone(1, "2023-01-01T00:00:00Z"),
        ...Array.from({ length: 99 }, (_, i) => restMilestone(i + 2, "2030-01-01T00:00:00Z")),
      ];
      mockOctokit.rest.issues.listMilestones.mockResolvedValueOnce(restPage(firstPage));

      const result = await repository.findByDueDate(new Date("2024-01-01T00:00:00.000Z"));

      expect(result).toHaveLength(1);
      expect(mockOctokit.rest.issues.listMilestones).toHaveBeenCalledTimes(1);
    });

    it("getOverdue lists only open milestones", async () => {
      mockOctokit.rest.issues.listMilestones.mockResolvedValueOnce(
        restPage([restMilestone(1, "2020-01-01T00:00:00Z")])
      );

      const result = await repository.getOverdue();

      expect(result).toHaveLength(1);
      expect(mockOctokit.rest.issues.listMilestones).toHaveBeenCalledWith(
        expect.objectContaining({ state: "open", sort: "due_on", direction: "asc" })
      );
    });
  });

  describe("findAll", () => {
    const milestoneNode = (n: number) => ({
      id: `M_${n}`,
      number: n,
      title: `v${n}`,
      description: "",
      dueOn: null,
      state: "OPEN",
      createdAt: "2025-01-01T00:00:00Z",
      updatedAt: "2025-01-01T00:00:00Z",
      progressPercentage: 0,
      open: { totalCount: 0 },
      closed: { totalCount: 0 },
    });

    it("pages past the first 100 milestones", async () => {
      mockOctokit.graphql.mockImplementation(((_q: string, vars: { after: string | null }) => {
        const first = !vars.after;
        return Promise.resolve({
          repository: {
            milestones: {
              pageInfo: { hasNextPage: first, endCursor: first ? "c1" : null },
              nodes: first
                ? Array.from({ length: 100 }, (_, i) => milestoneNode(i + 1))
                : Array.from({ length: 30 }, (_, i) => milestoneNode(101 + i)),
            },
          },
        });
      }) as unknown as GraphqlFn);

      const milestones = await repository.findAll();

      expect(milestones).toHaveLength(130);
      expect(milestones[129].id).toBe("M_130");
    });
  });
  describe("update", () => {
    const restMilestone = (state: "open" | "closed") => ({
      data: {
        id: 1,
        number: 7,
        title: "Renamed",
        description: "d",
        due_on: null,
        state,
        created_at: "2023-01-01T00:00:00Z",
        updated_at: "2023-01-02T00:00:00Z",
        open_issues: 0,
        closed_issues: 2,
        node_id: "MI_7",
      },
      status: 200,
      headers: {},
    });

    it("does not send a state when the caller did not ask for one: renaming a closed milestone must not reopen it", async () => {
      mockOctokit.rest.issues.updateMilestone.mockResolvedValueOnce(restMilestone("closed"));

      const updated = await repository.update("7", { title: "Renamed" });

      const sent = mockOctokit.rest.issues.updateMilestone.mock.calls[0][0];
      expect(sent).toMatchObject({ milestone_number: 7, title: "Renamed" });
      expect(sent.state).toBeUndefined();
      expect(updated.status).toBe("closed");
    });

    it("sends the state when the caller asks for one", async () => {
      mockOctokit.rest.issues.updateMilestone.mockResolvedValueOnce(restMilestone("closed"));

      await repository.update("7", { status: "closed" });

      expect(mockOctokit.rest.issues.updateMilestone.mock.calls[0][0].state).toBe("closed");
    });
  });

  describe("findPage", () => {
    const node = (n: number) => ({
      id: `M_${n}`,
      number: n,
      title: `Milestone ${n}`,
      description: null,
      dueOn: null,
      state: "open",
      createdAt: "2023-01-01T00:00:00Z",
      updatedAt: "2023-01-01T00:00:00Z",
      progressPercentage: 25,
      open: { totalCount: 3 },
      closed: { totalCount: 1 },
    });

    it("reports the real progress of every milestone on the page, not 0/0/0", async () => {
      mockOctokit.graphql.mockResolvedValueOnce({
        repository: {
          milestones: {
            totalCount: 1,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [node(1)],
          },
        },
      });

      const page = await repository.findPage({ limit: 10 });

      expect(page.nodes[0].progress).toEqual({ percent: 25, complete: 1, total: 4 });
    });

    it("asks GitHub for one page filtered and ordered, and resumes from the cursor it is given", async () => {
      mockOctokit.graphql.mockResolvedValueOnce({
        repository: {
          milestones: {
            totalCount: 3,
            pageInfo: { hasNextPage: true, endCursor: "c2" },
            nodes: [node(1), node(2)],
          },
        },
      });

      const page = await repository.findPage({
        state: "closed",
        sort: "due_date",
        direction: "desc",
        limit: 2,
        after: "c0",
      });

      expect(mockOctokit.graphql.mock.calls[0][1]).toMatchObject({
        first: 2,
        after: "c0",
        states: ["CLOSED"],
        orderBy: { field: "DUE_DATE", direction: "DESC" },
      });
      expect(page.nodes.map((m) => m.number)).toEqual([1, 2]);
      expect(page.pageInfo).toEqual({ hasNextPage: true, endCursor: "c2" });
      expect(page.totalCount).toBe(3);
    });

    it("does not filter by state when asked for all", async () => {
      mockOctokit.graphql.mockResolvedValueOnce({
        repository: {
          milestones: {
            totalCount: 0,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [],
          },
        },
      });

      await repository.findPage({ state: "all", limit: 10 });

      expect(mockOctokit.graphql.mock.calls[0][1]).toMatchObject({ states: null });
    });
  });
});
