import { describe, expect, it, vi } from "vitest";
import { PrdIssueReader } from "../../../../infrastructure/insights/PrdIssueReader";

function factory(options: {
  prds: Array<{ number: number; sub?: number }>;
  searchHits: Record<number, number[]>;
}) {
  const search = vi.fn(async ({ q }: { q: string }) => {
    const n = Number(/PRD #(\d+)/.exec(q)?.[1]);
    return { data: { items: (options.searchHits[n] ?? []).map((number) => ({ number })) } };
  });
  const listForRepo = vi.fn(async () => ({
    data: options.prds.map((p) => ({
      number: p.number,
      title: `PRD ${p.number}`,
      html_url: `https://github.com/o/r/issues/${p.number}`,
      created_at: "2026-12-01T00:00:00Z",
      sub_issues_summary: { total: p.sub ?? 0 },
    })),
  }));
  return {
    search,
    factory: {
      getOctokit: () => ({
        rest: { issues: { listForRepo }, search: { issuesAndPullRequests: search } },
      }),
      getConfig: () => ({ owner: "o", repo: "r" }),
    } as never,
  };
}

describe("PrdIssueReader", () => {
  it("counts tasks that name the PRD in their body when the sub-issue link is missing", async () => {
    const { factory: f } = factory({ prds: [{ number: 10 }], searchHits: { 10: [10, 11, 12] } });
    const [prd] = await new PrdIssueReader(f).listOpenPrds();
    // the PRD itself never counts as one of its own tasks
    expect(prd).toMatchObject({ number: 10, subIssueCount: 0, referencingIssueCount: 2 });
  });

  it("does not search for a PRD that already has sub-issues", async () => {
    const { factory: f, search } = factory({ prds: [{ number: 10, sub: 3 }], searchHits: {} });
    const [prd] = await new PrdIssueReader(f).listOpenPrds();
    expect(prd).toMatchObject({ subIssueCount: 3, referencingIssueCount: 0 });
    expect(search).not.toHaveBeenCalled();
  });
});
