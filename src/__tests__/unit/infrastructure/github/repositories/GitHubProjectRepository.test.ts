// filepath: /Users/vivek/grad-saas/mcp-github-project-manager/src/__tests__/unit/infrastructure/github/repositories/GitHubProjectRepository.test.ts

import { Octokit } from "@octokit/rest";
import { beforeEach, describe, expect, it, type Mocked, type MockedClass, vi } from "vitest";
import { ResourceStatus } from "../../../../../domain/resource-types";
import type { CreateProject } from "../../../../../domain/types";
import { GitHubConfig } from "../../../../../infrastructure/github/GitHubConfig";
import { GitHubProjectRepository } from "../../../../../infrastructure/github/repositories/GitHubProjectRepository";

// Mock Octokit
vi.mock("@octokit/rest");

describe("GitHubProjectRepository", () => {
  // createProjectV2 takes GraphQL node IDs, not the owner login / repo name, so
  // `create()` resolves them first via GetUserNodeId + GetRepositoryNodeId.
  const OWNER_NODE_ID = "U_kgDOtest-owner";
  const REPO_NODE_ID = "R_kgDOtest-repo";

  let repository: GitHubProjectRepository;
  let mockOctokit: Mocked<Octokit>;
  let config: GitHubConfig;

  beforeEach(() => {
    // Clear all mocks
    vi.clearAllMocks();

    // Create mock Octokit instance
    mockOctokit = {
      graphql: vi.fn(),
    } as unknown as Mocked<Octokit>;

    (Octokit as MockedClass<typeof Octokit>).mockImplementation(() => mockOctokit);

    // Create configuration
    config = new GitHubConfig("test-owner", "test-repo");

    // Create repository instance with octokit
    repository = new GitHubProjectRepository(mockOctokit, config);
  });

  describe("create", () => {
    it("should create a project successfully with description", async () => {
      // Arrange
      const projectData: CreateProject = {
        title: "Test Project",
        shortDescription: "Test Description",
        owner: "test-owner",
        visibility: "private",
        fields: [],
        views: [],
      };

      const mockCreateResponse = {
        id: "PVT_kwDOLhQ7gc4AOEbH",
        title: projectData.title,
        shortDescription: null, // No description on creation
        closed: false,
        createdAt: "2023-01-01T00:00:00Z",
        updatedAt: "2023-01-01T00:00:00Z",
      };

      const mockUpdateResponse = {
        id: "PVT_kwDOLhQ7gc4AOEbH",
        title: projectData.title,
        shortDescription: projectData.shortDescription,
        number: 7,
        url: "https://github.com/orgs/test-owner/projects/7",
        closed: false,
        createdAt: "2023-01-01T00:00:00Z",
        updatedAt: "2023-01-01T00:00:00Z",
      };

      mockOctokit.graphql
        // Owner login -> node ID
        .mockResolvedValueOnce({ user: { id: OWNER_NODE_ID } })
        // Repo name -> node ID
        .mockResolvedValueOnce({ repository: { id: REPO_NODE_ID } })
        // Create mutation
        .mockResolvedValueOnce({
          createProjectV2: {
            projectV2: mockCreateResponse,
          },
        })
        // Update mutation (description)
        .mockResolvedValueOnce({
          updateProjectV2: {
            projectV2: mockUpdateResponse,
          },
        });

      // Act
      const result = await repository.create(projectData);

      // Assert
      expect(result).toEqual({
        id: mockUpdateResponse.id,
        type: "project",
        title: mockUpdateResponse.title,
        description: mockUpdateResponse.shortDescription,
        owner: config.owner,
        number: 7,
        url: "https://github.com/orgs/test-owner/projects/7",
        status: ResourceStatus.ACTIVE,
        visibility: projectData.visibility,
        views: projectData.views,
        fields: projectData.fields,
        createdAt: mockUpdateResponse.createdAt,
        updatedAt: mockUpdateResponse.updatedAt,
        closed: mockUpdateResponse.closed,
      });

      // Verify node-ID resolution happens before the mutation
      expect(mockOctokit.graphql).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining("query GetUserNodeId"),
        expect.objectContaining({ login: config.owner })
      );
      expect(mockOctokit.graphql).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining("query GetRepositoryNodeId"),
        expect.objectContaining({ owner: config.owner, repo: config.repo })
      );

      // Verify third call - create project with resolved node IDs (no description)
      expect(mockOctokit.graphql).toHaveBeenNthCalledWith(
        3,
        expect.stringContaining("mutation($input: CreateProjectV2Input!)"),
        expect.objectContaining({
          input: expect.objectContaining({
            ownerId: OWNER_NODE_ID,
            title: projectData.title,
            repositoryId: REPO_NODE_ID,
          }),
        })
      );

      // Verify the input does NOT contain description (schema compliance)
      expect(mockOctokit.graphql).toHaveBeenNthCalledWith(
        3,
        expect.stringContaining("mutation($input: CreateProjectV2Input!)"),
        expect.objectContaining({
          input: expect.not.objectContaining({
            description: expect.anything(),
            shortDescription: expect.anything(),
          }),
        })
      );

      // Verify fourth call - update project with description
      expect(mockOctokit.graphql).toHaveBeenNthCalledWith(
        4,
        expect.stringContaining("mutation($input: UpdateProjectV2Input!)"),
        expect.objectContaining({
          input: expect.objectContaining({
            projectId: mockCreateResponse.id,
            shortDescription: projectData.shortDescription,
          }),
        })
      );

      expect(mockOctokit.graphql).toHaveBeenCalledTimes(4);
    });

    it("should create a project successfully without description", async () => {
      // Arrange
      const projectData: CreateProject = {
        title: "Test Project",
        owner: "test-owner",
        visibility: "private",
        fields: [],
        views: [],
      };

      const mockCreateResponse = {
        id: "PVT_kwDOLhQ7gc4AOEbH",
        title: projectData.title,
        shortDescription: null,
        number: 7,
        url: "https://github.com/orgs/test-owner/projects/7",
        closed: false,
        createdAt: "2023-01-01T00:00:00Z",
        updatedAt: "2023-01-01T00:00:00Z",
      };

      mockOctokit.graphql
        .mockResolvedValueOnce({ user: { id: OWNER_NODE_ID } })
        .mockResolvedValueOnce({ repository: { id: REPO_NODE_ID } })
        .mockResolvedValueOnce({
          createProjectV2: {
            projectV2: mockCreateResponse,
          },
        });

      // Act
      const result = await repository.create(projectData);

      // Assert
      expect(result).toEqual({
        id: mockCreateResponse.id,
        type: "project",
        title: mockCreateResponse.title,
        description: "", // Empty when no description provided
        owner: config.owner,
        number: 7,
        url: "https://github.com/orgs/test-owner/projects/7",
        status: ResourceStatus.ACTIVE,
        visibility: projectData.visibility,
        views: projectData.views,
        fields: projectData.fields,
        createdAt: mockCreateResponse.createdAt,
        updatedAt: mockCreateResponse.updatedAt,
        closed: mockCreateResponse.closed,
      });

      // Two node-ID lookups + the create mutation; no description update needed
      expect(mockOctokit.graphql).toHaveBeenCalledTimes(3);
      expect(mockOctokit.graphql).toHaveBeenNthCalledWith(
        3,
        expect.stringContaining("mutation($input: CreateProjectV2Input!)"),
        expect.objectContaining({
          input: expect.objectContaining({
            ownerId: OWNER_NODE_ID,
            title: projectData.title,
            repositoryId: REPO_NODE_ID,
          }),
        })
      );
    });

    it("should throw error if project creation fails", async () => {
      // Arrange
      const projectData: CreateProject = {
        title: "Test Project",
        shortDescription: "Test Description",
        owner: "test-owner",
        visibility: "private",
        fields: [],
        views: [],
      };

      mockOctokit.graphql.mockRejectedValueOnce(new Error("Creation failed"));

      // Act & Assert
      await expect(repository.create(projectData)).rejects.toThrow(/Creation failed/);
    });

    it("should handle error if project creation succeeds but description update fails", async () => {
      // Arrange
      const projectData: CreateProject = {
        title: "Test Project",
        shortDescription: "Test Description",
        owner: "test-owner",
        visibility: "private",
        fields: [],
        views: [],
      };

      const mockCreateResponse = {
        id: "PVT_kwDOLhQ7gc4AOEbH",
        title: projectData.title,
        shortDescription: null,
        number: 7,
        url: "https://github.com/orgs/test-owner/projects/7",
        closed: false,
        createdAt: "2023-01-01T00:00:00Z",
        updatedAt: "2023-01-01T00:00:00Z",
      };

      // Mock successful creation but failed description update
      mockOctokit.graphql
        .mockResolvedValueOnce({
          createProjectV2: {
            projectV2: mockCreateResponse,
          },
        })
        .mockRejectedValueOnce(new Error("Update failed"));

      // Act & Assert
      await expect(repository.create(projectData)).rejects.toThrow(/Update failed/);
    });
  });

  describe("owner and visibility", () => {
    const projectPayload = {
      id: "PVT_1",
      title: "P",
      shortDescription: null,
      number: 3,
      url: "https://github.com/orgs/acme/projects/3",
      closed: false,
      createdAt: "2023-01-01T00:00:00Z",
      updatedAt: "2023-01-01T00:00:00Z",
    };
    const inputsOf = (needle: string) =>
      (mockOctokit.graphql as unknown as ReturnType<typeof vi.fn>).mock.calls
        .filter(([q]: unknown[]) => String(q).includes(needle))
        .map(([, vars]: unknown[]) => (vars as { input: Record<string, unknown> }).input);

    it("creates the project under an organization owner and makes it public", async () => {
      (mockOctokit.graphql as unknown as ReturnType<typeof vi.fn>).mockImplementation(
        (query: string) => {
          if (query.includes("GetUserNodeId")) return Promise.resolve({ user: null });
          if (query.includes("GetOrganizationNodeId"))
            return Promise.resolve({ organization: { id: "O_acme" } });
          if (query.includes("createProjectV2"))
            return Promise.resolve({ createProjectV2: { projectV2: projectPayload } });
          return Promise.resolve({ updateProjectV2: { projectV2: projectPayload } });
        }
      );

      const created = await repository.create({
        title: "P",
        owner: "acme",
        visibility: "public",
      });

      const [createInput] = inputsOf("createProjectV2(");
      expect(createInput.ownerId).toBe("O_acme");
      // The configured repo belongs to a different owner, so it is not linked.
      expect(createInput.repositoryId).toBeUndefined();
      expect(inputsOf("updateProjectV2(")[0]).toMatchObject({ projectId: "PVT_1", public: true });
      expect(created.owner).toBe("acme");
      expect(created.visibility).toBe("public");
    });

    it("update applies visibility through updateProjectV2 public", async () => {
      (mockOctokit.graphql as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        updateProjectV2: { projectV2: projectPayload },
      });
      await repository.update("PVT_1", { visibility: "public" });
      expect(inputsOf("updateProjectV2(")[0].public).toBe(true);
      await repository.update("PVT_1", { visibility: "private" });
      expect(inputsOf("updateProjectV2(")[1].public).toBe(false);
      await repository.update("PVT_1", { title: "x" });
      expect(inputsOf("updateProjectV2(")[2].public).toBeUndefined();
    });

    it("update reports the project's real visibility when only the title changes", async () => {
      (mockOctokit.graphql as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        updateProjectV2: { projectV2: { ...projectPayload, public: true } },
      });
      const updated = await repository.update("PVT_1", { title: "x" });
      expect(updated.visibility).toBe("public");
    });
  });

  describe("findById", () => {
    it("should find a project by id", async () => {
      // Arrange
      const projectId = "PVT_kwDOLhQ7gc4AOEbH";
      const mockProjectResponse = {
        id: projectId,
        title: "Test Project",
        shortDescription: "Test Description",
        number: 7,
        url: "https://github.com/orgs/test-owner/projects/7",
        closed: false,
        createdAt: "2023-01-01T00:00:00Z",
        updatedAt: "2023-01-01T00:00:00Z",
      };

      mockOctokit.graphql.mockResolvedValueOnce({
        node: mockProjectResponse,
      });

      // Act
      const result = await repository.findById(projectId);

      // Assert
      expect(result).toEqual({
        id: projectId,
        type: "project",
        title: mockProjectResponse.title,
        description: mockProjectResponse.shortDescription || "",
        owner: config.owner,
        number: 7,
        url: "https://github.com/orgs/test-owner/projects/7",
        status: ResourceStatus.ACTIVE,
        visibility: "private", // Default value when not provided
        views: [],
        fields: [],
        createdAt: mockProjectResponse.createdAt,
        updatedAt: mockProjectResponse.updatedAt,
        closed: false,
      });
    });

    it("maps public:true to visibility public", async () => {
      mockOctokit.graphql.mockResolvedValueOnce({
        node: {
          id: "PVT_1",
          title: "P",
          shortDescription: null,
          number: 7,
          url: "https://github.com/orgs/test-owner/projects/7",
          closed: false,
          public: true,
          createdAt: "2023-01-01T00:00:00Z",
          updatedAt: "2023-01-01T00:00:00Z",
        },
      });

      const result = await repository.findById("PVT_1");

      expect(result?.visibility).toBe("public");
      expect(String(mockOctokit.graphql.mock.calls[0][0])).toMatch(/\bpublic\b/);
    });

    it("should return null if project not found", async () => {
      // Arrange
      mockOctokit.graphql.mockResolvedValueOnce({
        node: null,
      });

      // Act
      const result = await repository.findById("non-existent-id");

      // Assert
      expect(result).toBeNull();
    });
  });

  describe("findAll", () => {
    it("should list all projects", async () => {
      // Arrange
      const mockProjects = [
        {
          id: "PVT_kwDOLhQ7gc4AOEbH",
          title: "Test Project",
          shortDescription: "Test Description",
          number: 7,
          url: "https://github.com/orgs/test-owner/projects/7",
          closed: false,
          createdAt: "2023-01-01T00:00:00Z",
          updatedAt: "2023-01-01T00:00:00Z",
        },
      ];

      mockOctokit.graphql.mockResolvedValueOnce({
        repository: {
          projectsV2: {
            nodes: mockProjects,
          },
        },
      });

      // Act
      const result = await repository.findAll();

      // Assert
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe(mockProjects[0].id);
      expect(result[0].title).toBe(mockProjects[0].title);
      // number/url must come from GitHub, not be derived from the opaque node id (that yielded NaN)
      expect(result[0].number).toBe(7);
      expect(result[0].url).toBe("https://github.com/orgs/test-owner/projects/7");
    });

    it("should filter projects by status", async () => {
      // Arrange
      const mockProjects = [
        {
          id: "PVT_kwDOLhQ7gc4AOEbH",
          title: "Active Project",
          shortDescription: "Should be included",
          closed: false,
          createdAt: "2023-01-01T00:00:00Z",
          updatedAt: "2023-01-01T00:00:00Z",
        },
        {
          id: "PVT_kwDOLhQ7gc4AOEbI",
          title: "Closed Project",
          shortDescription: "Should be excluded",
          closed: true,
          createdAt: "2023-01-01T00:00:00Z",
          updatedAt: "2023-01-01T00:00:00Z",
        },
      ];

      mockOctokit.graphql.mockResolvedValueOnce({
        repository: {
          projectsV2: {
            nodes: mockProjects,
          },
        },
      });

      // Act
      const result = await repository.findAll();
      const filteredResult = result.filter((p) => p.status === ResourceStatus.ACTIVE);

      // Assert
      expect(filteredResult.length).toBe(1);
      expect(filteredResult[0].title).toBe("Active Project");
      expect(filteredResult[0].status).toBe(ResourceStatus.ACTIVE);
    });
  });

  describe("delete", () => {
    it("should delete a project", async () => {
      // Arrange
      const projectId = "PVT_kwDOLhQ7gc4AOEbH";

      mockOctokit.graphql.mockResolvedValueOnce({
        deleteProjectV2: {
          projectV2: {
            id: projectId,
          },
        },
      });

      // Act & Assert
      await expect(repository.delete(projectId)).resolves.not.toThrow();
      expect(mockOctokit.graphql).toHaveBeenCalledWith(
        expect.stringContaining("mutation($input: DeleteProjectV2Input!)"),
        expect.objectContaining({
          input: {
            projectId: projectId,
          },
        })
      );
    });
  });
  describe("findPage", () => {
    const edge = (n: number, closed: boolean) => ({
      cursor: `cur-${n}`,
      node: {
        id: `PVT_${n}`,
        title: `Project ${n}`,
        shortDescription: null,
        number: n,
        url: `https://github.com/users/test-owner/projects/${n}`,
        closed,
        createdAt: "2023-01-01T00:00:00Z",
        updatedAt: "2023-01-01T00:00:00Z",
      },
    });
    const connection = (
      edges: ReturnType<typeof edge>[],
      hasNextPage: boolean,
      endCursor: string | null
    ) => ({
      repository: {
        projectsV2: { totalCount: 5, pageInfo: { hasNextPage, endCursor }, edges },
      },
    });

    it("fills a page with projects of the requested state and resumes right after the last one it returned", async () => {
      // GitHub page 1: closed, open, closed, open, open  (limit 2 open => stops at project 4)
      mockOctokit.graphql.mockResolvedValueOnce(
        connection(
          [edge(1, true), edge(2, false), edge(3, true), edge(4, false), edge(5, false)],
          true,
          "cur-5"
        )
      );

      const page = await repository.findPage({ state: "active", limit: 2 });

      expect(page.nodes.map((p) => p.number)).toEqual([2, 4]);
      // the cursor is after project 4, not after project 5: project 5 is on the next page
      expect(page.pageInfo).toEqual({ hasNextPage: true, endCursor: "cur-4" });
    });

    it("keeps scanning GitHub pages until the page is full or the projects run out", async () => {
      mockOctokit.graphql
        .mockResolvedValueOnce(connection([edge(1, true), edge(2, true)], true, "cur-2"))
        .mockResolvedValueOnce(connection([edge(3, false)], false, "cur-3"));

      const page = await repository.findPage({ state: "active", limit: 5 });

      expect(page.nodes.map((p) => p.number)).toEqual([3]);
      expect(page.pageInfo.hasNextPage).toBe(false);
      expect(mockOctokit.graphql.mock.calls[1][1]).toMatchObject({ after: "cur-2" });
    });

    it("returns closed projects when asked for them", async () => {
      mockOctokit.graphql.mockResolvedValueOnce(
        connection([edge(1, true), edge(2, false)], false, "cur-2")
      );

      const page = await repository.findPage({ state: "closed", limit: 10 });

      expect(page.nodes.map((p) => p.number)).toEqual([1]);
      expect(page.nodes[0].status).toBe(ResourceStatus.CLOSED);
    });
  });

  describe("findByOwner", () => {
    const node = (number: number, closed = false) => ({
      id: `PVT_${number}`,
      title: `Project ${number}`,
      shortDescription: null,
      number,
      url: `https://github.com/orgs/acme/projects/${number}`,
      closed,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
    });
    const connection = (
      nodes: ReturnType<typeof node>[],
      totalCount = nodes.length,
      next: string | null = null
    ) => ({
      repositoryOwner: {
        projectsV2: {
          totalCount,
          pageInfo: { hasNextPage: next !== null, endCursor: next },
          nodes,
        },
      },
    });

    it("lists a user's projects through one repositoryOwner lookup", async () => {
      mockOctokit.graphql.mockResolvedValueOnce(connection([node(2), node(1)], 2));

      const { projects, totalCount } = await repository.findByOwner("kunwarVivek");

      expect(projects.map((p) => [p.number, p.id, p.owner])).toEqual([
        [2, "PVT_2", "kunwarVivek"],
        [1, "PVT_1", "kunwarVivek"],
      ]);
      expect(totalCount).toBe(2);
      const [query, variables] = mockOctokit.graphql.mock.calls[0] as [
        string,
        Record<string, unknown>,
      ];
      // `user(login)` is null for an organization and `organization(login)` errors for a
      // user, so the lookup must not use either.
      expect(query).toContain("repositoryOwner(login: $owner)");
      expect(query).toContain("... on ProjectV2Owner");
      expect(query).not.toMatch(/\buser\(login/);
      expect(query).not.toMatch(/organization\(login/);
      expect(variables).toMatchObject({ owner: "kunwarVivek", search: "is:open", first: 20 });
    });

    it("lists an organization's projects the same way", async () => {
      mockOctokit.graphql.mockResolvedValueOnce(connection([node(7)], 15));

      const { projects, totalCount } = await repository.findByOwner("acme");

      expect(projects).toHaveLength(1);
      expect(projects[0]).toMatchObject({ id: "PVT_7", owner: "acme", closed: false });
      expect(totalCount).toBe(15);
    });

    it("returns nothing for an unknown owner", async () => {
      mockOctokit.graphql.mockResolvedValueOnce({ repositoryOwner: null });

      await expect(repository.findByOwner("nobody-here")).resolves.toEqual({
        projects: [],
        totalCount: 0,
      });
    });

    it("is bounded by the limit and pages until it is reached", async () => {
      mockOctokit.graphql
        .mockResolvedValueOnce(connection([node(5), node(4)], 9, "C1"))
        .mockResolvedValueOnce(connection([node(3)], 9, "C2"));

      const { projects } = await repository.findByOwner("acme", { limit: 3 });

      expect(projects.map((p) => p.number)).toEqual([5, 4, 3]);
      expect(mockOctokit.graphql).toHaveBeenCalledTimes(2);
      expect(mockOctokit.graphql.mock.calls[1][1]).toMatchObject({ after: "C1", first: 1 });
    });

    it("includes closed projects only when asked", async () => {
      mockOctokit.graphql.mockResolvedValueOnce(connection([node(1, true)]));

      const { projects } = await repository.findByOwner("acme", { includeClosed: true });

      expect(projects[0].closed).toBe(true);
      expect(mockOctokit.graphql.mock.calls[0][1]).toMatchObject({ search: null });
    });
  });
});
