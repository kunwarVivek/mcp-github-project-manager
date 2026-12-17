import { describe, expect, it, vi } from "vitest";
import { ProjectSnapshotSchema } from "../../../../../domain/insights/snapshot";
import { GitHubConfig } from "../../../../../infrastructure/github/GitHubConfig";
import { GitHubProjectSnapshotRepository } from "../../../../../infrastructure/github/repositories/GitHubProjectSnapshotRepository";
import { asOctokit } from "../../../../helpers/mockTypes";

const rate = (cost: number, remaining = 4900) => ({
  cost,
  remaining,
  limit: 5000,
  resetAt: "2026-12-07T13:00:00Z",
});

function issueItem(n: number, extra: Record<string, unknown> = {}, fieldValues: unknown[] = []) {
  return {
    id: `PVTI_${n}`,
    content: {
      __typename: "Issue",
      id: `I_${n}`,
      number: n,
      title: `Issue ${n}`,
      url: `https://github.com/o/r/issues/${n}`,
      state: "OPEN",
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-05T00:00:00Z",
      closedAt: null,
      labels: { nodes: [{ name: "bug" }] },
      assignees: { nodes: [{ login: "ann" }] },
      milestone: { number: 3 },
      blockedBy: { nodes: [{ number: 99, state: "OPEN" }] },
      parent: { number: 1 },
      comments: { nodes: [] },
      ...extra,
    },
    fieldValues: { nodes: fieldValues },
  };
}

const text = (name: string, value: string) => ({
  __typename: "ProjectV2ItemFieldTextValue",
  text: value,
  field: { name },
});

function harness(handlers: {
  items: Array<{ nodes: unknown[]; hasNext: boolean; total?: number }>;
  prs?: unknown[];
  mergedPrs?: unknown[];
  prTotal?: number;
}) {
  let itemPage = 0;
  const graphql = vi.fn(async (query: string, vars: Record<string, unknown>) => {
    if (query.includes("query SnapshotMeta")) {
      return {
        rateLimit: rate(1),
        node: {
          id: "PVT_1",
          title: "Board",
          fields: {
            nodes: [
              {
                dataType: "ITERATION",
                configuration: {
                  iterations: [
                    { id: "it2", title: "Sprint 2", startDate: "2026-12-01", duration: 14 },
                  ],
                  completedIterations: [
                    { id: "it1", title: "Sprint 1", startDate: "2026-11-01", duration: 14 },
                  ],
                },
              },
              null,
            ],
          },
        },
      };
    }
    if (query.includes("query SnapshotItems")) {
      const page = handlers.items[itemPage++];
      return {
        rateLimit: rate(5),
        node: {
          items: {
            totalCount: page.total ?? page.nodes.length,
            pageInfo: {
              hasNextPage: page.hasNext,
              endCursor: page.hasNext ? `c${itemPage}` : null,
            },
            nodes: page.nodes,
          },
        },
        _vars: vars,
      };
    }
    if (query.includes("query SnapshotMilestones")) {
      return {
        rateLimit: rate(1),
        repository: {
          milestones: {
            totalCount: 1,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 3,
                title: "v2",
                dueOn: "2026-12-31T00:00:00Z",
                state: "OPEN",
                open: { totalCount: 4 },
                closed: { totalCount: 6 },
              },
            ],
          },
        },
      };
    }
    if (query.includes("query SnapshotMergedPullRequests")) {
      return {
        rateLimit: rate(1, 4890),
        repository: {
          pullRequests: {
            totalCount: (handlers.mergedPrs ?? []).length,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: handlers.mergedPrs ?? [],
          },
        },
      };
    }
    return {
      rateLimit: rate(2, 4891),
      repository: {
        pullRequests: {
          totalCount: handlers.prTotal ?? (handlers.prs ?? []).length,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: handlers.prs ?? [],
        },
      },
    };
  });
  const repo = new GitHubProjectSnapshotRepository(
    asOctokit({ graphql }),
    new GitHubConfig("o", "r")
  );
  return { repo, graphql };
}

describe("GitHubProjectSnapshotRepository", () => {
  it("follows cursors across pages and sums every page's GraphQL cost", async () => {
    const { repo, graphql } = harness({
      items: [
        { nodes: [issueItem(1), issueItem(2)], hasNext: true, total: 3 },
        { nodes: [issueItem(3)], hasNext: false, total: 3 },
      ],
    });
    const data = await repo.read("PVT_1");

    expect(data.items.map((i) => i.number)).toEqual([1, 2, 3]);
    const itemCalls = graphql.mock.calls.filter(([q]) => q.includes("query SnapshotItems"));
    expect(itemCalls[1][1]).toMatchObject({ after: "c1" });
    // meta 1 + items 5+5 + milestones 1 + prs 2 + merged prs 1
    expect(data.graphqlCost).toBe(15);
    expect(data.pages).toBe(6);
    expect(data.rateLimitRemaining).toBe(4890);
    expect(data.truncation).toMatchObject({ items: false, pullRequests: false, notes: [] });
  });

  it("reports truncation with GitHub's total instead of returning a silent partial board", async () => {
    const { repo, graphql } = harness({
      items: [{ nodes: [issueItem(1), issueItem(2)], hasNext: true, total: 50 }],
    });
    const data = await repo.read("PVT_1", { maxItems: 2 });

    expect(data.items).toHaveLength(2);
    expect(data.truncation.items).toBe(true);
    expect(data.truncation.notes).toEqual(["items capped at 2 of 50"]);
    expect(data.totals.items).toBe(50);
    // never asks for more than the cap allows
    const itemCalls = graphql.mock.calls.filter(([q]) => q.includes("query SnapshotItems"));
    expect(itemCalls).toHaveLength(1);
    expect(itemCalls[0][1]).toMatchObject({ first: 2 });
  });

  it("parses agent claim fields, board fields, sprint, blockers and rejections", async () => {
    const item = issueItem(
      7,
      {
        comments: {
          nodes: [{ body: "## Agent Work Rejected\n\nfix tests" }, { body: "lgtm" }, null],
        },
      },
      [
        text("agent_claimed_by", "agent-a"),
        text("agent_claimed_at", "2026-12-06T10:00:00Z"),
        text("agent_started_at", "2026-12-05T08:00:00Z"),
        text("agent_heartbeat_at", "2026-12-06T11:30:00Z"),
        text("Status Entered At", "2026-12-06T09:15:00Z"),
        text("agent_status", "review"),
        {
          __typename: "ProjectV2ItemFieldSingleSelectValue",
          name: "In Progress",
          field: { name: "Status" },
        },
        {
          __typename: "ProjectV2ItemFieldSingleSelectValue",
          name: "P1",
          field: { name: "Priority" },
        },
        { __typename: "ProjectV2ItemFieldNumberValue", number: 5, field: { name: "Story Points" } },
        { __typename: "ProjectV2ItemFieldNumberValue", number: 8, field: { name: "Estimate" } },
        {
          __typename: "ProjectV2ItemFieldIterationValue",
          iterationId: "it2",
          title: "Sprint 2",
          startDate: "2026-12-01",
          duration: 14,
          field: { name: "Sprint" },
        },
        null,
      ]
    );
    const { repo } = harness({ items: [{ nodes: [item], hasNext: false }] });
    const [parsed] = (await repo.read("PVT_1")).items;

    expect(parsed).toMatchObject({
      number: 7,
      claimedBy: "agent-a",
      claimedAt: "2026-12-06T10:00:00.000Z",
      startedAt: "2026-12-05T08:00:00.000Z",
      heartbeat: "2026-12-06T11:30:00.000Z",
      statusEnteredAt: "2026-12-06T09:15:00.000Z",
      agentStatus: "review",
      reviewState: "awaiting_review",
      status: "In Progress",
      priority: "P1",
      points: 5,
      estimate: 8,
      rejectionCount: 1,
      milestoneNumber: 3,
      parentNumber: 1,
      labels: ["bug"],
      assignees: ["ann"],
      blockedBy: [{ number: 99, state: "open" }],
      sprint: { iterationId: "it2", title: "Sprint 2", durationDays: 14 },
    });
  });

  it("names who delivered a closed item from its newest hand-over comment, and only a closed one", async () => {
    const handOver = (id: string) => ({
      body: `## Agent Work Submitted for Review\n\n**Agent:** Eng (\`${id}\`)\n**Submitted at:** 2026-12-05T10:00:00Z`,
    });
    const closed = (n: number, nodes: unknown[]) =>
      issueItem(n, { state: "CLOSED", closedAt: "2026-12-06T00:00:00Z", comments: { nodes } });
    const { repo } = harness({
      items: [
        {
          nodes: [
            closed(1, [
              handOver("agent-a"),
              { body: "## Agent Work Rejected\n\nfix tests" },
              handOver("agent-b"),
              { body: "## Agent Work Approved\n\n**Reviewer:** R (`rev`)" },
              null,
            ]),
            closed(2, [handOver("agent-a"), { body: "## Agent Work Rejected\n\nfix tests" }]),
            closed(3, [{ body: "closed by hand" }]),
            issueItem(4, { comments: { nodes: [handOver("agent-a")] } }),
          ],
          hasNext: false,
        },
      ],
    });
    const items = (await repo.read("PVT_1")).items;

    expect(items.map((i) => [i.number, i.state, i.deliveredBy])).toEqual([
      [1, "closed", "agent-b"],
      [2, "closed", undefined],
      [3, "closed", undefined],
      [4, "open", undefined],
    ]);
  });

  it("dates a review hand-over by claimed-at only while nobody holds the claim", async () => {
    const field = (name: string, value: string) => ({
      __typename: "ProjectV2ItemFieldSingleSelectValue",
      name: value,
      field: { name },
    });
    const handedOver = issueItem(5, {}, [
      field("agent_status", "review"),
      text("agent_claimed_at", "2026-12-04T10:00:00.000Z"),
    ]);
    const reviewerHolds = issueItem(6, {}, [
      field("agent_status", "review"),
      text("agent_claimed_by", "rev1"),
      text("agent_claimed_at", "2026-12-05T10:00:00.000Z"),
    ]);
    const working = issueItem(7, {}, [
      field("agent_status", "in_progress"),
      text("agent_claimed_by", "a1"),
      text("agent_claimed_at", "2026-12-05T10:00:00.000Z"),
    ]);
    const { repo } = harness({
      items: [{ nodes: [handedOver, reviewerHolds, working], hasNext: false }],
    });
    const byNumber = new Map((await repo.read("PVT_1")).items.map((i) => [i.number, i]));
    expect(byNumber.get(5)?.reviewRequestedAt).toBe("2026-12-04T10:00:00.000Z");
    expect(byNumber.get(6)?.reviewRequestedAt).toBeUndefined();
    expect(byNumber.get(7)?.reviewRequestedAt).toBeUndefined();
  });

  it("skips draft issues and pull-request items, and keeps unclaimed items claim-free", async () => {
    const draft = {
      id: "PVTI_d",
      content: { __typename: "DraftIssue" },
      fieldValues: { nodes: [] },
    };
    const pr = { id: "PVTI_p", content: { __typename: "PullRequest" }, fieldValues: { nodes: [] } };
    const { repo } = harness({ items: [{ nodes: [draft, pr, issueItem(4)], hasNext: false }] });
    const data = await repo.read("PVT_1");

    expect(data.items.map((i) => i.number)).toEqual([4]);
    expect(data.items[0].claimedBy).toBeUndefined();
    expect(data.items[0].reviewState).toBeUndefined();
  });

  it("maps PR CI rollup, review decision and linked issues", async () => {
    const pr = (n: number, rollup: string | null, decision: string | null) => ({
      number: n,
      title: `PR ${n}`,
      url: `https://github.com/o/r/pull/${n}`,
      state: "OPEN",
      isDraft: n === 12,
      author: n === 12 ? null : { login: "bob" },
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-02T00:00:00Z",
      reviewDecision: decision,
      commits: {
        nodes: [{ commit: { statusCheckRollup: rollup ? { state: rollup } : null } }],
      },
      closingIssuesReferences: { nodes: n === 10 ? [{ number: 7 }, { number: 8 }] : [] },
    });
    const { repo } = harness({
      items: [{ nodes: [], hasNext: false }],
      prs: [
        pr(10, "FAILURE", "CHANGES_REQUESTED"),
        pr(11, "SUCCESS", "APPROVED"),
        pr(12, null, null),
      ],
    });
    const prs = (await repo.read("PVT_1")).pullRequests;

    expect(prs[0]).toMatchObject({
      number: 10,
      ciState: "failure",
      reviewDecision: "changes_requested",
      linkedIssueNumbers: [7, 8],
      author: "bob",
    });
    expect(prs[1]).toMatchObject({ ciState: "success", reviewDecision: "approved" });
    expect(prs[2]).toMatchObject({ ciState: "none", reviewDecision: "none", isDraft: true });
    expect(prs[2].author).toBeUndefined();
  });

  it("reads recently merged PRs (bounded by days) so a merged PR with a task still in review is visible", async () => {
    const merged = (n: number, mergedAt: string) => ({
      number: n,
      title: `PR ${n}`,
      url: `https://github.com/o/r/pull/${n}`,
      state: "MERGED",
      isDraft: false,
      author: { login: "bob" },
      createdAt: "2026-11-01T00:00:00Z",
      updatedAt: mergedAt,
      mergedAt,
      reviewDecision: "APPROVED",
      closingIssuesReferences: { nodes: [{ number: 7 }] },
    });
    const { repo } = harness({
      items: [{ nodes: [], hasNext: false }],
      mergedPrs: [merged(20, "2026-12-06T00:00:00Z"), merged(21, "2026-11-01T00:00:00Z")],
    });
    const prs = (await repo.read("PVT_1", { now: new Date("2026-12-07T00:00:00Z") })).pullRequests;

    expect(prs.map((p) => p.number)).toEqual([20]);
    expect(prs[0]).toMatchObject({ state: "merged", linkedIssueNumbers: [7] });
  });

  it("marks iterations done from the completed list or by end date, and milestones carry counts", async () => {
    const { repo } = harness({ items: [{ nodes: [], hasNext: false }] });
    const data = await repo.read("PVT_1", { now: new Date("2026-12-07T00:00:00Z") });

    expect(data.iterations).toEqual([
      { id: "it1", title: "Sprint 1", startDate: "2026-11-01", durationDays: 14, done: true },
      { id: "it2", title: "Sprint 2", startDate: "2026-12-01", durationDays: 14, done: false },
    ]);
    expect(data.milestones[0]).toMatchObject({ number: 3, openIssues: 4, closedIssues: 6 });
  });

  it("produces data that satisfies the snapshot schema", async () => {
    const { repo } = harness({ items: [{ nodes: [issueItem(1)], hasNext: false }] });
    const data = await repo.read("PVT_1");
    const parsed = ProjectSnapshotSchema.safeParse({
      meta: {
        projectId: data.projectId,
        title: data.title,
        repo: data.repo,
        takenAt: data.takenAt,
        graphqlCost: data.graphqlCost,
        pages: data.pages,
        truncation: data.truncation,
        totals: data.totals,
      },
      items: data.items,
      milestones: data.milestones,
      iterations: data.iterations,
      pullRequests: data.pullRequests,
      agents: [],
      platform: { claimDrift: {} },
    });
    expect(parsed.error).toBeUndefined();
  });

  it("carries the repository each board item's issue lives in", async () => {
    const other = issueItem(5, { repository: { nameWithOwner: "o/other" } });
    const { repo, graphql } = harness({ items: [{ nodes: [other], hasNext: false }] });
    const data = await repo.read("PVT_1");

    expect(data.items[0]?.repository).toBe("o/other");
    const itemCall = graphql.mock.calls.find(([q]) => q.includes("query SnapshotItems"));
    expect(itemCall?.[0]).toMatch(/repository \{ nameWithOwner \}/);
  });

  it("fails clearly when the project does not exist", async () => {
    const graphql = vi.fn(async () => ({ rateLimit: rate(1), node: null }));
    const repo = new GitHubProjectSnapshotRepository(
      asOctokit({ graphql }),
      new GitHubConfig("o", "r")
    );
    await expect(repo.read("PVT_missing")).rejects.toThrow(/PVT_missing.*not found/);
  });
});
