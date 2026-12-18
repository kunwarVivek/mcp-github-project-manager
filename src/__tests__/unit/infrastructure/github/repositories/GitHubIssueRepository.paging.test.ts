import type { Octokit } from "@octokit/rest";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { GitHubConfig } from "../../../../../infrastructure/github/GitHubConfig";
import { GitHubIssueRepository } from "../../../../../infrastructure/github/repositories/GitHubIssueRepository";

const node = (n: number, state = "OPEN") => ({
  id: `I_${n}`,
  number: n,
  title: `Issue ${n}`,
  body: "",
  state,
  createdAt: "2025-01-01T00:00:00Z",
  updatedAt: "2025-01-01T00:00:00Z",
  assignees: { nodes: [] },
  labels: { nodes: [] },
  milestone: null,
});

/** A repository holding `total` issues, served `first` at a time through cursors. */
function serveIssues(graphql: Mock, total: number) {
  graphql.mockImplementation((_query: string, vars: { first: number; after: string | null }) => {
    const start = vars.after ? Number(vars.after) : 0;
    const end = Math.min(start + vars.first, total);
    const nodes = Array.from({ length: end - start }, (_, i) => node(start + i + 1));
    return Promise.resolve({
      repository: {
        issues: {
          totalCount: total,
          pageInfo: { hasNextPage: end < total, endCursor: String(end) },
          nodes,
        },
      },
    });
  });
}

describe("GitHubIssueRepository issue listing beyond one page", () => {
  let graphql: Mock;
  let repository: GitHubIssueRepository;

  beforeEach(() => {
    graphql = vi.fn();
    const octokit = { graphql, rest: {} } as unknown as Octokit;
    repository = new GitHubIssueRepository(octokit, new GitHubConfig("o", "r"));
  });

  it("findAll returns issues beyond the first 100", async () => {
    serveIssues(graphql, 250);

    const issues = await repository.findAll();

    expect(issues).toHaveLength(250);
    expect(issues[249].number).toBe(250);
  });

  it("findPage returns the requested limit across pages and reports the total", async () => {
    serveIssues(graphql, 450);

    const page = await repository.findPage({ limit: 230 });

    expect(page.issues).toHaveLength(230);
    expect(page.totalCount).toBe(450);
    expect(page.truncated).toBe(true);
  });

  it("findPage is not truncated when every match fits in the limit", async () => {
    serveIssues(graphql, 40);

    const page = await repository.findPage({ limit: 100 });

    expect(page.issues).toHaveLength(40);
    expect(page.truncated).toBe(false);
  });

  it("findPage sends the filters to GitHub instead of filtering client-side", async () => {
    serveIssues(graphql, 3);

    await repository.findPage({
      state: "closed",
      labels: ["bug"],
      assignee: "alice",
      sort: "updated",
      direction: "asc",
    });

    const vars = graphql.mock.calls[0][1];
    expect(vars.states).toEqual(["CLOSED"]);
    expect(vars.labels).toEqual(["bug"]);
    expect(vars.filterBy).toEqual({ assignee: "alice" });
    expect(vars.orderBy).toEqual({ field: "UPDATED_AT", direction: "ASC" });
  });

  it("findPage with two labels returns only issues carrying both", async () => {
    const labelled = (n: number, names: string[]) => ({
      ...node(n),
      labels: { nodes: names.map((name) => ({ name })) },
    });
    const all = [labelled(1, ["bug"]), labelled(2, ["bug", "p1"])];
    graphql.mockImplementation((query: string, vars: { searchQuery?: string }) => {
      const page = (nodes: unknown[]) => ({
        totalCount: nodes.length,
        issueCount: nodes.length,
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes,
      });
      if (query.includes("search(")) {
        // GitHub search ANDs repeated label: qualifiers.
        const wanted = [...(vars.searchQuery ?? "").matchAll(/label:"([^"]+)"/g)].map((m) => m[1]);
        return Promise.resolve({
          search: page(
            all.filter((i) => wanted.every((w) => i.labels.nodes.some((l) => l.name === w)))
          ),
        });
      }
      // The issues connection treats `labels` as any-of.
      return Promise.resolve({ repository: { issues: page(all) } });
    });

    const result = await repository.findPage({ labels: ["bug", "p1"], state: "all" });

    expect(result.issues.map((i) => i.number)).toEqual([2]);
    expect(result.totalCount).toBe(1);
    const search = graphql.mock.calls[0][1].searchQuery as string;
    expect(search).toContain("repo:o/r");
    expect(search).toContain("is:issue");
  });

  it("findPage filters by a milestone NUMBER directly, without a node lookup", async () => {
    serveIssues(graphql, 1);

    await repository.findPage({ milestoneId: "29" });

    expect(graphql).toHaveBeenCalledTimes(1);
    expect(graphql.mock.calls[0][1].filterBy).toEqual({ milestoneNumber: "29" });
  });

  it("findPage resolves a milestone node id to its number first", async () => {
    serveIssues(graphql, 1);
    const listing = graphql.getMockImplementation() as (q: string, v: never) => unknown;
    graphql.mockImplementation((q: string, v: { id?: string }) =>
      v.id === "MI_abc" ? Promise.resolve({ node: { number: 7 } }) : listing(q, v as never)
    );

    await repository.findPage({ milestoneId: "MI_abc" });

    expect(graphql.mock.calls[1][1].filterBy).toEqual({ milestoneNumber: "7" });
  });

  it("findPage asks GitHub for unassigned issues when assignee is 'none'", async () => {
    serveIssues(graphql, 1);

    await repository.findPage({ assignee: "none" });

    // GitHub treats `null` as "no assignee"; the literal login "none" is rejected.
    expect(graphql.mock.calls[0][1].filterBy).toEqual({ assignee: null });
  });

  it("findPage maps milestone 'none' and '*' to GitHub's has-none / has-any filters", async () => {
    serveIssues(graphql, 1);

    await repository.findPage({ milestoneId: "none" });
    await repository.findPage({ milestoneId: "*" });

    expect(graphql).toHaveBeenCalledTimes(2);
    expect(graphql.mock.calls[0][1].filterBy).toEqual({ milestoneNumber: null });
    expect(graphql.mock.calls[1][1].filterBy).toEqual({ milestoneNumber: "*" });
  });

  it("findPage asks for no state restriction when state is all", async () => {
    serveIssues(graphql, 1);

    await repository.findPage({ state: "all" });

    expect(graphql.mock.calls[0][1].states).toBeNull();
  });

  it('findPage reports an open issue as status "open" (GitHub\'s state, the filter vocabulary)', async () => {
    graphql.mockResolvedValue({
      repository: {
        issues: {
          totalCount: 1,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [node(7, "OPEN")],
        },
      },
    });

    const page = await repository.findPage({ state: "open" });

    expect(page.issues[0].status).toBe("open");
  });

  it("findPage maps closed issues", async () => {
    graphql.mockResolvedValue({
      repository: {
        issues: {
          totalCount: 1,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [node(7, "CLOSED")],
        },
      },
    });

    const page = await repository.findPage({ state: "closed" });

    expect(page.issues[0].status).toBe("closed");
  });

  it("multi-label list with a milestone number does not look the milestone up twice", async () => {
    graphql.mockImplementation((query: string, vars: { id?: string }) => {
      if (query.includes("milestone(number")) {
        return Promise.resolve({ repository: { milestone: { title: "v1" } } });
      }
      if (vars.id) return Promise.resolve({ node: { number: 7 } });
      return Promise.resolve({
        search: {
          issueCount: 0,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [],
        },
      });
    });

    await repository.findPage({ labels: ["a", "b"], milestoneId: "MI_abc" });

    expect(graphql.mock.calls.filter(([q]) => (q as string).includes("node(id"))).toHaveLength(1);
  });

  it("multi-label list reports the 1000-result search cap as capped", async () => {
    graphql.mockResolvedValue({
      search: {
        issueCount: 1500,
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [node(1)],
      },
    });

    const page = await repository.findIssuePage({ labels: ["a", "b"], limit: 1 });

    expect(page.capped).toBe(true);
  });
});
