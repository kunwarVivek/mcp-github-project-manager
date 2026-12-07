import type { SnapshotPrd } from "../../domain/insights/snapshot";
import { PRD_LABEL } from "../../services/ai/context/PRDStore";
import type { GitHubRepositoryFactory } from "../github/GitHubRepositoryFactory";

/** One page is the bound: a repository with more open PRDs than this has a planning problem of its own. */
const MAX_PRDS = 50;

interface IssueWithSubIssues {
  number: number;
  title: string;
  html_url: string;
  created_at: string;
  pull_request?: unknown;
  sub_issues_summary?: { total?: number };
}

/**
 * Reads the repository's open `prd` issues (a PRD is an issue labelled `prd`, see
 * `PRDStore`) with the number of sub-issues GitHub reports under each. PRD issues are not
 * necessarily items of the project board, so the project snapshot cannot see them.
 */
export class PrdIssueReader {
  constructor(private readonly factory: GitHubRepositoryFactory) {}

  async listOpenPrds(): Promise<SnapshotPrd[]> {
    const octokit = this.factory.getOctokit();
    const { owner, repo } = this.factory.getConfig();
    const { data } = await octokit.rest.issues.listForRepo({
      owner,
      repo,
      labels: PRD_LABEL,
      state: "open",
      per_page: MAX_PRDS,
    });
    const prds = (data as IssueWithSubIssues[]).filter((issue) => issue.pull_request === undefined);
    return Promise.all(
      prds.map(async (issue) => {
        const subIssueCount = issue.sub_issues_summary?.total ?? 0;
        return {
          number: issue.number,
          title: issue.title,
          url: issue.html_url,
          createdAt: issue.created_at,
          subIssueCount,
          // Tasks whose sub-issue link failed still name the PRD in their body.
          referencingIssueCount:
            subIssueCount > 0 ? 0 : await this.countReferencingIssues(owner, repo, issue.number),
        };
      })
    );
  }

  /** Issues (not the PRD itself) whose body says "Part of PRD #<number>". */
  private async countReferencingIssues(owner: string, repo: string, prd: number): Promise<number> {
    const { data } = await this.factory.getOctokit().rest.search.issuesAndPullRequests({
      q: `repo:${owner}/${repo} is:issue "Part of PRD #${prd}" in:body`,
      per_page: 5,
    });
    return data.items.filter((hit) => hit.number !== prd).length;
  }
}
