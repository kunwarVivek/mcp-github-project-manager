/** `agent_work.check_work_status`: the state of a task's pull request and its reviews. */
import type { WorkProduct } from "../../../../../domain/agent-orchestration-types";
import { mapErrorToMCPError } from "../../../../../services/utils/ErrorMapper";
import { WorkProductStore } from "../../../../agent/WorkProductStore";
import type { OctokitInstance } from "../../../../github/types";
import { createGitHubFactory } from "../../../tool-factory";

export interface CheckWorkStatusArgs {
  taskId: string;
  prNumber?: number;
}

const REVIEWS_PER_PAGE = 100;

/**
 * A pull request review as the REST API returns it (snake_case wire shape),
 * reduced to the fields this tool reads. Distinct from the domain
 * `PullRequestReview`, which is the normalized entity form.
 */
interface RestPullRequestReview {
  id: number;
  user?: { login?: string | null } | null;
  body?: string | null;
  state: string;
  submitted_at?: string | null;
}

/**
 * Fetch every review of a pull request.
 *
 * `pulls.listReviews` serves 30 reviews per page by default and the endpoint
 * has no cursor, so a pull request with more reviews than a single page holds
 * silently loses the rest - and with them the review that decides its
 * outcome. The endpoint paginates with `per_page` and `page`; a page that
 * comes back shorter than requested is the last one.
 */
async function fetchPullRequestReviews(
  octokit: OctokitInstance,
  owner: string,
  repo: string,
  pullNumber: number
): Promise<RestPullRequestReview[]> {
  const reviews: RestPullRequestReview[] = [];
  let page = 1;

  while (true) {
    const { data } = await octokit.rest.pulls.listReviews({
      owner,
      repo,
      pull_number: pullNumber,
      per_page: REVIEWS_PER_PAGE,
      page,
    });

    reviews.push(...data);

    if (data.length < REVIEWS_PER_PAGE) break;
    page++;
  }

  return reviews;
}

/**
 * Is `candidate` a more recent review than `current`?
 *
 * A review carries `submitted_at` once it is submitted; a draft review (state
 * PENDING) has none and never displaces a submitted review.
 */
function isNewerReview(candidate: RestPullRequestReview, current: RestPullRequestReview): boolean {
  const candidateTime = candidate.submitted_at ? Date.parse(candidate.submitted_at) : NaN;
  const currentTime = current.submitted_at ? Date.parse(current.submitted_at) : NaN;

  if (!Number.isNaN(candidateTime) && !Number.isNaN(currentTime)) {
    return candidateTime > currentTime;
  }
  if (!Number.isNaN(candidateTime)) return true;
  if (!Number.isNaN(currentTime)) return false;
  // Neither carries a timestamp: the API returns reviews oldest first, so the
  // one seen later is the newer one.
  return true;
}

/**
 * Keep the newest review of every author.
 *
 * The REST API returns the reviews of a pull request oldest first, so the last
 * review of an author is the newest one - but the choice is made on
 * `submitted_at`, so it does not depend on the ordering alone. A review that
 * carries a state but no body (a comment-only review) states no decision and
 * is skipped, so it cannot mask an approval.
 */
function selectLatestReviews(reviews: RestPullRequestReview[]): Map<string, RestPullRequestReview> {
  const latest = new Map<string, RestPullRequestReview>();

  for (const review of reviews) {
    if (review.state === "COMMENTED" && !review.body) continue;

    const author = review.user?.login ?? "unknown";
    const current = latest.get(author);
    if (!current || isNewerReview(review, current)) {
      latest.set(author, review);
    }
  }

  return latest;
}

/**
 * Execute the check_work_status tool.
 * Checks PR state and review status for a task's work product.
 */
export async function executeCheckWorkStatus(args: CheckWorkStatusArgs): Promise<{
  content: Array<{ type: "text"; text: string }>;
  structuredContent: {
    taskId: string;
    prNumber?: number;
    prState?: string;
    reviewStatus?: string;
    reviewComments?: Array<{ author: string; state: string; body: string }>;
    actionRequired?: string;
  };
}> {
  try {
    const factory = createGitHubFactory();
    const octokit = factory.getOctokit();
    const config = factory.getConfig();

    let prNumber = args.prNumber;

    // If no prNumber provided, look it up from the WorkProductStore
    if (!prNumber) {
      const issueNumber = parseInt(args.taskId, 10);
      if (!Number.isNaN(issueNumber)) {
        const wpStore = new WorkProductStore(factory);
        const products = await wpStore.listForIssue(issueNumber);
        const latest = [...products].reverse().find((p: WorkProduct) => p.prNumber != null);
        prNumber = latest?.prNumber;
      }
    }

    if (!prNumber) {
      return {
        content: [{ type: "text", text: `No PR found for task ${args.taskId}` }],
        structuredContent: {
          taskId: args.taskId,
          prState: "none",
          reviewStatus: "none",
          actionRequired:
            "No PR associated with this task. Submit a work product with a PR number first.",
        },
      };
    }

    // Fetch PR details
    const { data: pr } = await octokit.rest.pulls.get({
      owner: config.owner,
      repo: config.repo,
      pull_number: prNumber,
    });

    // Fetch reviews (paginated: the REST endpoint serves 30 per page by default)
    const reviews = await fetchPullRequestReviews(octokit, config.owner, config.repo, prNumber);

    // Determine PR state
    let prState: string;
    if (pr.merged) {
      prState = "merged";
    } else if (pr.draft) {
      prState = "draft";
    } else {
      prState = pr.state; // 'open' | 'closed'
    }

    // Determine review status from the latest substantive review per reviewer
    const reviewMap = selectLatestReviews(reviews);

    let reviewStatus = "pending";
    const hasApproval = [...reviewMap.values()].some((r) => r.state === "APPROVED");
    const hasChangesRequested = [...reviewMap.values()].some(
      (r) => r.state === "CHANGES_REQUESTED"
    );

    if (hasChangesRequested) {
      reviewStatus = "changes_requested";
    } else if (hasApproval) {
      reviewStatus = "approved";
    }

    const reviewComments = [...reviewMap.entries()].map(([author, r]) => ({
      author,
      state: r.state,
      body: r.body ?? "",
    }));

    // Determine action required
    let actionRequired: string | undefined;
    if (prState === "merged") {
      actionRequired = "PR merged. Complete the task.";
    } else if (reviewStatus === "changes_requested") {
      actionRequired = "Address review feedback and push updates.";
    } else if (reviewStatus === "approved") {
      actionRequired = "PR approved. Ready to merge and complete the task.";
    } else if (prState === "draft") {
      actionRequired = "Mark PR as ready for review.";
    } else {
      actionRequired = "Waiting for review.";
    }

    const summary = `PR #${prNumber}: ${prState}, review: ${reviewStatus}`;

    return {
      content: [{ type: "text", text: summary }],
      structuredContent: {
        taskId: args.taskId,
        prNumber,
        prState,
        reviewStatus,
        reviewComments,
        actionRequired,
      },
    };
  } catch (error) {
    throw mapErrorToMCPError(error);
  }
}
