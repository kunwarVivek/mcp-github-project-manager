import { describe, expect, it, vi } from "vitest";
import { ResourceNotFoundError, UnknownIssueTypeError } from "../../../../../domain/errors";
import { GitHubConfig } from "../../../../../infrastructure/github/GitHubConfig";
import { GitHubIssueRepository } from "../../../../../infrastructure/github/repositories/GitHubIssueRepository";
import type { OctokitInstance } from "../../../../../infrastructure/github/types";

/**
 * The native issue capabilities — GitHub's own issue edges, issue types and
 * project membership. There is no label emulation: a schema error surfaces.
 */

/** The error GitHub returns when the schema does not know a field. */
function missingFieldError(
  field: string,
  type: string
): Error & { errors: Array<{ message: string }> } {
  const message = `Field '${field}' doesn't exist on type '${type}'`;
  const error = new Error(message) as Error & { errors: Array<{ message: string }> };
  error.errors = [{ message }];
  return error;
}

interface GraphQLCall {
  query: string;
  variables: Record<string, unknown>;
}

type GraphQLHandler = (query: string, variables: Record<string, unknown>) => unknown;

function makeRepository(handler: GraphQLHandler) {
  const calls: GraphQLCall[] = [];
  const octokit = {
    graphql: vi.fn(async (query: string, variables: Record<string, unknown>) => {
      // The allow-list lookup of node ids is covered by GitHubRepository.nodeAllowList.test.ts.
      if (query.includes("NodeRepositories")) return { nodes: [] };
      calls.push({ query, variables });
      return handler(query, variables);
    }),
  } as unknown as OctokitInstance;

  const repository = new GitHubIssueRepository(
    octokit,
    new GitHubConfig("test-owner", "test-repo")
  );

  return { repository, calls, octokit };
}

/** The plain issue read the repository issues before every native call. */
const ISSUE_READ = {
  repository: {
    issue: {
      id: "I_7",
      number: 7,
      title: "Blocked issue",
      body: "body",
      state: "OPEN",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      assignees: { nodes: [] },
      labels: { nodes: [] },
      milestone: null,
      issueType: null,
      blockedBy: { nodes: [] },
      blocking: { nodes: [] },
      projectItems: { nodes: [] },
    },
  },
};

/** The plain issue read, for the issue the query asks for. */
function issueRead(variables: Record<string, unknown>) {
  const number = Number(variables.number);
  return {
    repository: {
      issue: { ...ISSUE_READ.repository.issue, id: `I_${number}`, number },
    },
  };
}

describe("GitHubIssueRepository — native issue dependencies", () => {
  it("reads the native blocked-by edges", async () => {
    const { repository } = makeRepository((query, variables) => {
      if (query.includes("query ListBlockers")) {
        return {
          node: {
            id: "I_7",
            number: 7,
            blockedBy: {
              nodes: [{ id: "I_3", number: 3, title: "Blocker", state: "OPEN" }],
            },
          },
        };
      }
      return issueRead(variables);
    });

    const blockers = await repository.listBlockers("7");

    expect(blockers).toEqual([
      {
        issueId: "I_7",
        issueNumber: 7,
        blockingIssueId: "I_3",
        blockingIssueNumber: 3,
        title: "Blocker",
        state: "OPEN",
      },
    ]);
  });

  it("does not read blockers from blocked-by labels", async () => {
    const { repository } = makeRepository((query, variables) => {
      if (query.includes("query ListBlockers")) {
        return { node: { id: "I_7", number: 7, blockedBy: { nodes: [] } } };
      }
      return issueRead(variables);
    });

    await expect(repository.listBlockers("7")).resolves.toEqual([]);
  });

  it("surfaces a GraphQL schema error on blockedBy instead of falling back to labels", async () => {
    const { repository, calls } = makeRepository((query, variables) => {
      if (query.includes("query ListBlockers")) {
        throw missingFieldError("blockedBy", "Issue");
      }
      return issueRead(variables);
    });

    await expect(repository.listBlockers("7")).rejects.toThrow("doesn't exist on type 'Issue'");
    expect(calls.some((call) => call.query.includes("UpdateIssueLabels"))).toBe(false);
    expect(calls.some((call) => call.query.includes("GetIssueLabels"))).toBe(false);
  });

  it("surfaces a schema error on blocking without scanning every issue", async () => {
    const { repository, calls } = makeRepository((query, variables) => {
      if (query.includes("query ListBlocking")) {
        throw missingFieldError("blocking", "Issue");
      }
      return issueRead(variables);
    });

    await expect(repository.listBlocking("7")).rejects.toThrow("doesn't exist on type");
    expect(calls.some((call) => call.query.includes("issues(first"))).toBe(false);
  });

  it("reads the issues an issue blocks from the native blocking edges", async () => {
    const { repository } = makeRepository((query, variables) => {
      if (query.includes("query ListBlocking")) {
        return {
          node: {
            id: "I_7",
            number: 7,
            blocking: {
              nodes: [{ id: "I_9", number: 9, title: "Downstream", state: "OPEN" }],
            },
          },
        };
      }
      return issueRead(variables);
    });

    const blocking = await repository.listBlocking("7");

    expect(blocking).toEqual([
      {
        issueId: "I_9",
        issueNumber: 9,
        blockingIssueId: "I_7",
        blockingIssueNumber: 7,
        title: "Downstream",
        state: "OPEN",
      },
    ]);
  });

  it("adds a blocker with the native mutation", async () => {
    const { repository, calls } = makeRepository((query, variables) => {
      if (query.includes("mutation AddBlockedBy")) {
        return {
          addBlockedBy: {
            issue: { id: "I_7", number: 7 },
            blockingIssue: { id: "I_3", number: 3, title: "Blocker", state: "OPEN" },
          },
        };
      }
      return issueRead(variables);
    });

    const dependency = await repository.addBlocker("7", "3");

    expect(dependency).toEqual({
      issueId: "I_7",
      issueNumber: 7,
      blockingIssueId: "I_3",
      blockingIssueNumber: 3,
      title: "Blocker",
      state: "OPEN",
    });

    const mutation = calls.find((call) => call.query.includes("mutation AddBlockedBy"));
    expect(mutation?.variables.input).toEqual({
      issueId: "I_7",
      blockingIssueId: "I_3",
    });
  });

  it("removes a blocker with the native mutation", async () => {
    const { repository, calls } = makeRepository((query, variables) => {
      if (query.includes("query ListBlockers")) {
        return {
          node: {
            id: "I_7",
            number: 7,
            blockedBy: { nodes: [{ id: "I_3", number: 3, title: "Blocker", state: "OPEN" }] },
          },
        };
      }
      if (query.includes("mutation RemoveBlockedBy")) {
        return {
          removeBlockedBy: {
            issue: { id: "I_7", number: 7 },
            blockingIssue: { id: "I_3", number: 3 },
          },
        };
      }
      return issueRead(variables);
    });

    await repository.removeBlocker("7", "3");

    const mutation = calls.find((call) => call.query.includes("mutation RemoveBlockedBy"));
    expect(mutation?.variables.input).toEqual({
      issueId: "I_7",
      blockingIssueId: "I_3",
    });
  });

  it("refuses to remove a blocker edge that does not exist and sends no mutation", async () => {
    const { repository, calls } = makeRepository((query, variables) => {
      if (query.includes("query ListBlockers")) {
        return { node: { id: "I_7", number: 7, blockedBy: { nodes: [] } } };
      }
      return issueRead(variables);
    });

    await expect(repository.removeBlocker("7", "3")).rejects.toBeInstanceOf(ResourceNotFoundError);
    expect(calls.some((call) => call.query.includes("mutation RemoveBlockedBy"))).toBe(false);
  });

  it("surfaces a schema error on addBlockedBy and writes no label", async () => {
    const { repository, calls } = makeRepository((query, variables) => {
      if (query.includes("mutation AddBlockedBy")) {
        throw missingFieldError("addBlockedBy", "Mutation");
      }
      return issueRead(variables);
    });

    await expect(repository.addBlocker("7", "3")).rejects.toThrow("doesn't exist on type");
    expect(calls.some((call) => call.query.includes("UpdateIssueLabels"))).toBe(false);
  });

  it("surfaces errors that are not about a missing native field", async () => {
    const { repository } = makeRepository((query, variables) => {
      if (query.includes("query ListBlockers")) {
        throw new Error("Bad credentials");
      }
      return issueRead(variables);
    });

    await expect(repository.listBlockers("7")).rejects.toThrow("Bad credentials");
  });
});

describe("GitHubIssueRepository — native issue types", () => {
  it("reads the native issue type of an issue", async () => {
    const { repository } = makeRepository((query, variables) => {
      if (query.includes("query GetIssueType")) {
        return {
          node: {
            id: "I_7",
            number: 7,
            issueType: {
              id: "IT_1",
              name: "Bug",
              color: "RED",
              description: "An unexpected problem",
              isEnabled: true,
            },
          },
        };
      }
      return issueRead(variables);
    });

    const issueType = await repository.getIssueType("7");

    expect(issueType).toEqual({
      id: "IT_1",
      name: "Bug",
      color: "RED",
      description: "An unexpected problem",
      isEnabled: true,
    });
  });

  it("reports no type for an issue without a native type, ignoring type: labels", async () => {
    const { repository } = makeRepository((query, variables) => {
      if (query.includes("query GetIssueType")) {
        return { node: { id: "I_7", number: 7, issueType: null } };
      }
      return issueRead(variables);
    });

    await expect(repository.getIssueType("7")).resolves.toBeNull();
  });

  it("surfaces a schema error on issueType instead of falling back to labels", async () => {
    const { repository } = makeRepository((query, variables) => {
      if (query.includes("query GetIssueType")) {
        throw missingFieldError("issueType", "Issue");
      }
      return issueRead(variables);
    });

    await expect(repository.getIssueType("7")).rejects.toThrow("doesn't exist on type");
  });

  it("writes the native issue type with the native mutation", async () => {
    const { repository, calls } = makeRepository((query, variables) => {
      if (query.includes("query ListIssueTypes")) {
        return {
          repository: {
            issueTypes: {
              nodes: [
                { id: "IT_1", name: "Bug", color: "RED", description: null, isEnabled: true },
              ],
            },
          },
        };
      }
      if (query.includes("mutation UpdateIssueIssueType")) {
        return {
          updateIssueIssueType: {
            issue: {
              id: "I_7",
              number: 7,
              issueType: {
                id: "IT_1",
                name: "Bug",
                color: "RED",
                description: null,
                isEnabled: true,
              },
            },
          },
        };
      }
      return issueRead(variables);
    });

    const issueType = await repository.setIssueType("7", "Bug");

    expect(issueType).toEqual({
      id: "IT_1",
      name: "Bug",
      color: "RED",
      description: undefined,
      isEnabled: true,
    });

    const mutation = calls.find((call) => call.query.includes("mutation UpdateIssueIssueType"));
    expect(mutation?.variables.input).toEqual({
      issueId: "I_7",
      issueTypeId: "IT_1",
    });
  });

  it("surfaces a schema error on the native mutation and writes no label", async () => {
    const { repository, calls } = makeRepository((query, variables) => {
      if (query.includes("query ListIssueTypes")) {
        return {
          repository: {
            issueTypes: {
              nodes: [
                { id: "IT_1", name: "Bug", color: "RED", description: null, isEnabled: true },
              ],
            },
          },
        };
      }
      if (query.includes("mutation UpdateIssueIssueType")) {
        throw missingFieldError("updateIssueIssueType", "Mutation");
      }
      return issueRead(variables);
    });

    await expect(repository.setIssueType("7", "Bug")).rejects.toThrow("doesn't exist on type");
    expect(calls.some((call) => call.query.includes("UpdateIssueLabels"))).toBe(false);
  });

  it("refuses an unknown type with the available types and writes nothing", async () => {
    const { repository, calls } = makeRepository((query, variables) => {
      if (query.includes("query ListIssueTypes")) {
        return {
          repository: {
            issueTypes: {
              nodes: [
                { id: "IT_1", name: "Task", color: "YELLOW", description: null, isEnabled: true },
                { id: "IT_2", name: "Bug", color: "RED", description: null, isEnabled: true },
                { id: "IT_3", name: "Feature", color: "BLUE", description: null, isEnabled: true },
              ],
            },
          },
        };
      }
      return issueRead(variables);
    });

    const failure = await repository.setIssueType("7", "Chore").catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(UnknownIssueTypeError);
    expect((failure as UnknownIssueTypeError).available).toEqual(["Task", "Bug", "Feature"]);
    expect((failure as UnknownIssueTypeError).message).toContain(
      "Available issue types: Task, Bug, Feature"
    );
    expect(calls.some((call) => call.query.includes("mutation"))).toBe(false);
  });

  it("resolves a native type on a user-owned repository from the repository catalogue", async () => {
    const { repository, calls } = makeRepository((query, variables) => {
      if (query.includes("query ListIssueTypes")) {
        // repository(owner, name) { issueTypes } on a user-owned repository (verified live).
        return {
          repository: {
            issueTypes: {
              nodes: [
                {
                  id: "IT_T",
                  name: "Task",
                  color: "YELLOW",
                  description: "A task",
                  isEnabled: true,
                },
                { id: "IT_B", name: "Bug", color: "RED", description: "A bug", isEnabled: true },
              ],
            },
          },
        };
      }
      if (query.includes("mutation UpdateIssueIssueType")) {
        return {
          updateIssueIssueType: {
            issue: {
              id: "I_7",
              number: 7,
              issueType: {
                id: "IT_B",
                name: "Bug",
                color: "RED",
                description: "A bug",
                isEnabled: true,
              },
            },
          },
        };
      }
      return issueRead(variables);
    });

    const applied = await repository.setIssueType("7", "bug");

    expect(applied?.name).toBe("Bug");
    const mutation = calls.find((call) => call.query.includes("mutation UpdateIssueIssueType"));
    expect(mutation?.variables.input).toEqual({ issueId: "I_7", issueTypeId: "IT_B" });
    const catalogue = calls.find((call) => call.query.includes("query ListIssueTypes"));
    expect(catalogue?.query).toContain("issueTypes(first: $first)");
    expect(catalogue?.query).not.toContain("... on Organization");
  });

  it("does not mask a failed catalogue read", async () => {
    const { repository, calls } = makeRepository((query, variables) => {
      if (query.includes("query ListIssueTypes")) {
        throw new Error("Bad credentials");
      }
      return issueRead(variables);
    });

    await expect(repository.setIssueType("7", "Bug")).rejects.toThrow("Bad credentials");
    expect(calls.some((call) => call.query.includes("mutation UpdateIssueLabels"))).toBe(false);
  });

  it("lists the issue type catalogue of the repository owner", async () => {
    const { repository } = makeRepository((query, variables) => {
      if (query.includes("query ListIssueTypes")) {
        return {
          repository: {
            issueTypes: {
              nodes: [
                { id: "IT_1", name: "Bug", color: "RED", description: null, isEnabled: true },
              ],
            },
          },
        };
      }
      return issueRead(variables);
    });

    const types = await repository.listIssueTypes();

    expect(types).toEqual([
      {
        id: "IT_1",
        name: "Bug",
        color: "RED",
        description: undefined,
        isEnabled: true,
      },
    ]);
  });
});

describe("GitHubIssueRepository — reverse project membership", () => {
  it("reads the projects an issue is a member of", async () => {
    const { repository } = makeRepository((query, variables) => {
      if (query.includes("query GetIssueProjectMembership")) {
        return {
          node: {
            id: "I_7",
            number: 7,
            projectItems: {
              nodes: [
                {
                  id: "PVTI_1",
                  project: { id: "PVT_1", number: 12, title: "Roadmap" },
                },
              ],
            },
          },
        };
      }
      return issueRead(variables);
    });

    const membership = await repository.getProjectMembership("7");

    expect(membership).toEqual({
      issueId: "I_7",
      projectIds: ["PVT_1"],
      itemIds: ["PVTI_1"],
      projects: [{ id: "PVT_1", number: 12, title: "Roadmap" }],
    });
  });

  it("answers whether the issue is in a project from live data", async () => {
    const { repository } = makeRepository((query, variables) => {
      if (query.includes("query GetIssueProjectMembership")) {
        return {
          node: {
            id: "I_7",
            number: 7,
            projectItems: {
              nodes: [
                {
                  id: "PVTI_1",
                  project: { id: "PVT_1", number: 12, title: "Roadmap" },
                },
              ],
            },
          },
        };
      }
      return issueRead(variables);
    });

    await expect(repository.isInProject("7", "PVT_1")).resolves.toBe(true);
    await expect(repository.isInProject("7", "PVT_2")).resolves.toBe(false);
  });

  it("reports the project membership on the issue itself", async () => {
    const { repository } = makeRepository((query, variables) => {
      if (query.includes("query($owner: String!, $repo: String!, $number: Int!)")) {
        return {
          repository: {
            issue: {
              ...ISSUE_READ.repository.issue,
              projectItems: {
                nodes: [
                  {
                    id: "PVTI_1",
                    project: { id: "PVT_1", number: 12, title: "Roadmap" },
                  },
                ],
              },
            },
          },
        };
      }
      return issueRead(variables);
    });

    const issue = await repository.findById("7");

    expect(issue?.projectIds).toEqual(["PVT_1"]);
  });
});

describe("GitHubIssueRepository — connection pagination", () => {
  it("follows pageInfo to read every project membership", async () => {
    const { repository, calls } = makeRepository((query, variables) => {
      if (query.includes("query GetIssueProjectMembership")) {
        const second = variables.after === "CURSOR_1";
        return {
          node: {
            id: "I_7",
            number: 7,
            projectItems: {
              nodes: [
                {
                  id: second ? "PVTI_2" : "PVTI_1",
                  project: {
                    id: second ? "PVT_2" : "PVT_1",
                    number: second ? 13 : 12,
                    title: second ? "Second" : "Roadmap",
                  },
                },
              ],
              pageInfo: { hasNextPage: !second, endCursor: second ? null : "CURSOR_1" },
            },
          },
        };
      }
      return issueRead(variables);
    });

    const membership = await repository.getProjectMembership("7");

    expect(membership.projectIds).toEqual(["PVT_1", "PVT_2"]);
    expect(membership.itemIds).toEqual(["PVTI_1", "PVTI_2"]);
    expect(
      calls.filter((call) => call.query.includes("query GetIssueProjectMembership"))
    ).toHaveLength(2);
  });
});
