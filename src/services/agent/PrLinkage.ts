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
        closingIssuesReferences(first: 50) { nodes { number repository { nameWithOwner } } }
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
      closingIssuesReferences: {
        nodes: Array<{ number: number; repository?: { nameWithOwner: string } }>;
      };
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

/**
 * `Closes #42`, `fixes #42`, `Resolved owner/repo#42`, ... in a PR description. A reference qualified
 * with another repository does not close this repository's issue of the same number.
 */
function hasClosingKeyword(body: string, issueNumber: number, repository: string): boolean {
  const pattern = new RegExp(
    `\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s*:?\\s+([\\w.-]+/[\\w.-]+)?#${issueNumber}(?!\\d)`,
    "gi"
  );
  return [...body.matchAll(pattern)].some(
    (match) => match[1] === undefined || sameRepository(match[1], repository)
  );
}

function sameRepository(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * Whether pull request `prNumber` exists and closes issue `issueNumber`: the
 * issue (of THIS repository) is in GitHub's `closingIssuesReferences` of the PR, or
 * the description carries a closing keyword for it. A task's PR that does not name
 * its issue leaves the review and the issue lifecycle disconnected. A PR closed
 * without merging is no evidence: `PR_CLOSED`.
 */
export async function checkPrLinksIssue(
  factory: GitHubRepositoryFactory,
  issueNumber: number,
  prNumber: number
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
  const repository = `${owner}/${repo}`;
  const linked =
    pr.closingIssuesReferences.nodes.some(
      (n) =>
        n.number === issueNumber &&
        (n.repository === undefined || sameRepository(n.repository.nameWithOwner, repository))
    ) || hasClosingKeyword(pr.body ?? "", issueNumber, repository);
  if (!linked) {
    return {
      ok: false,
      code: "PR_NOT_LINKED",
      message:
        `Pull request #${prNumber} does not reference issue #${issueNumber}. ` +
        `Add "Closes #${issueNumber}" to the PR description, then submit again.`,
    };
  }
  if (pr.state === "CLOSED") {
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
