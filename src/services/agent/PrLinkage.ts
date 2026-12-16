import type { TaskRefusalCode } from "../../domain/agent-orchestration-types";
import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";

const PULL_REQUEST_LINKS_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        number
        url
        state
        body
        closingIssuesReferences(first: 50) { nodes { number } }
      }
    }
  }
`;

interface PullRequestLinksResponse {
  repository: {
    pullRequest: {
      number: number;
      url: string;
      state?: string;
      body: string | null;
      closingIssuesReferences: { nodes: Array<{ number: number }> };
    } | null;
  };
}

export type PrLinkCheck =
  | { ok: true; prUrl: string }
  | {
      ok: false;
      code: Extract<TaskRefusalCode, "PR_NOT_FOUND" | "PR_NOT_LINKED" | "PR_CLOSED">;
      message: string;
    };

/** `Closes #42`, `fixes #42`, `Resolved owner/repo#42`, ... in a PR description. */
function hasClosingKeyword(body: string, issueNumber: number): boolean {
  const pattern = new RegExp(
    `\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s*:?\\s+(?:[\\w.-]+/[\\w.-]+)?#${issueNumber}(?!\\d)`,
    "i"
  );
  return pattern.test(body);
}

/**
 * Whether pull request `prNumber` exists and closes issue `issueNumber`: the
 * issue is in GitHub's `closingIssuesReferences` of the PR, or the description
 * carries a closing keyword for it. A task's PR that does not name its issue
 * leaves the review and the issue lifecycle disconnected.
 */
export async function checkPrLinksIssue(
  factory: GitHubRepositoryFactory,
  issueNumber: number,
  prNumber: number,
  /** `verdict`: the PR must still be open or merged (a PR closed without merging is not evidence). */
  options: { verdict?: boolean } = {}
): Promise<PrLinkCheck> {
  const { owner, repo } = factory.getConfig();
  let pr: PullRequestLinksResponse["repository"]["pullRequest"];
  try {
    const response = await factory.graphql<PullRequestLinksResponse>(PULL_REQUEST_LINKS_QUERY, {
      owner,
      repo,
      number: prNumber,
    });
    pr = response.repository.pullRequest;
  } catch (error) {
    // GitHub answers a NOT_FOUND GraphQL error (not `pullRequest: null`) for a missing PR.
    if (
      !/Could not resolve to a PullRequest/i.test(
        error instanceof Error ? error.message : String(error)
      )
    ) {
      throw error;
    }
    pr = null;
  }
  if (!pr) {
    return {
      ok: false,
      code: "PR_NOT_FOUND",
      message: `Pull request #${prNumber} does not exist in ${owner}/${repo}. Open the PR, then submit its number.`,
    };
  }
  const linked =
    pr.closingIssuesReferences.nodes.some((n) => n.number === issueNumber) ||
    hasClosingKeyword(pr.body ?? "", issueNumber);
  if (!linked) {
    return {
      ok: false,
      code: "PR_NOT_LINKED",
      message:
        `Pull request #${prNumber} does not reference issue #${issueNumber}. ` +
        `Add "Closes #${issueNumber}" to the PR description, then submit again.`,
    };
  }
  if (options.verdict && pr.state === "CLOSED") {
    return {
      ok: false,
      code: "PR_CLOSED",
      message:
        `Pull request #${prNumber} was closed without merging: it is no longer evidence for issue #${issueNumber}. ` +
        `Reopen it or open a new PR that closes the issue, record it with submit_work_product, and submit again.`,
    };
  }
  return { ok: true, prUrl: pr.url };
}
