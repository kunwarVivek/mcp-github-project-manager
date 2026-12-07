import { PoolWebhookSignalEvent, type PoolWebhookSignalKind } from "../../domain/events/PoolEvents";
import { closingIssueNumbers } from "./copilotPullRequest";

interface PullRequestLike {
  number?: unknown;
  body?: unknown;
  merged?: unknown;
  pull_requests?: unknown;
}

const REVIEW_ACTIONS: ReadonlySet<string> = new Set(["submitted", "dismissed"]);

function prNumbersOf(list: unknown): number[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((p) => {
    const n = (p as { number?: unknown } | null)?.number;
    return typeof n === "number" ? [n] : [];
  });
}

/**
 * The domain event for a verified webhook that can move a pool task, or undefined:
 * `pull_request.closed` (merged or abandoned), `pull_request_review.submitted|dismissed`,
 * and `check_run|check_suite.completed` (naming the PRs it gates). Pure: the caller
 * publishes it after the delivery was stored.
 */
export function poolSignalEventOf(
  eventType: string,
  payload: unknown
): PoolWebhookSignalEvent | undefined {
  const p = payload as {
    action?: unknown;
    repository?: { full_name?: unknown };
    pull_request?: PullRequestLike;
    review?: { state?: unknown };
    check_run?: PullRequestLike & { conclusion?: unknown };
    check_suite?: PullRequestLike & { conclusion?: unknown };
  };
  const repository = p?.repository?.full_name;
  if (typeof repository !== "string" || typeof p.action !== "string") return undefined;

  const build = (
    signal: PoolWebhookSignalKind,
    prNumbers: number[],
    issueNumbers: number[],
    extra: { reviewState?: string; conclusion?: string } = {}
  ): PoolWebhookSignalEvent =>
    PoolWebhookSignalEvent.create({ signal, repository, prNumbers, issueNumbers, ...extra });

  if (eventType === "pull_request" && p.action === "closed") {
    const pr = p.pull_request;
    if (typeof pr?.number !== "number") return undefined;
    return build(
      pr.merged === true ? "pr_merged" : "pr_closed",
      [pr.number],
      closingIssueNumbers(pr.body)
    );
  }

  if (eventType === "pull_request_review" && REVIEW_ACTIONS.has(p.action)) {
    const pr = p.pull_request;
    if (typeof pr?.number !== "number") return undefined;
    const state = typeof p.review?.state === "string" ? p.review.state.toLowerCase() : undefined;
    return build("pr_review", [pr.number], closingIssueNumbers(pr.body), {
      reviewState: p.action === "dismissed" ? "dismissed" : state,
    });
  }

  if ((eventType === "check_run" || eventType === "check_suite") && p.action === "completed") {
    const check = eventType === "check_run" ? p.check_run : p.check_suite;
    const prNumbers = prNumbersOf(check?.pull_requests);
    if (prNumbers.length === 0) return undefined;
    return build("check_result", prNumbers, [], {
      conclusion: typeof check?.conclusion === "string" ? check.conclusion : undefined,
    });
  }

  return undefined;
}
