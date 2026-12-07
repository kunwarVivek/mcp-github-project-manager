import {
  type CopilotPullRequestAction,
  CopilotPullRequestEvent,
} from "../../domain/events/AgentEvents";
import { isCopilotLogin } from "../../services/agent/CopilotWorkerService";

const ACTIONS: ReadonlySet<string> = new Set<CopilotPullRequestAction>([
  "opened",
  "ready_for_review",
  "closed",
]);

// GitHub's closing keywords; only same-repository `#N` references link an issue.
const CLOSING_KEYWORD = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)\b/gi;

/**
 * The domain event for a `pull_request` webhook payload when the Copilot coding
 * agent authored the PR, the action can move a task, and the body links an issue;
 * otherwise undefined. Pure: the caller publishes it.
 */
export function copilotPullRequestEventOf(payload: unknown): CopilotPullRequestEvent | undefined {
  const p = payload as {
    action?: unknown;
    repository?: { full_name?: unknown };
    pull_request?: { number?: unknown; body?: unknown; user?: { login?: unknown } };
  };
  const pr = p?.pull_request;
  if (!pr || typeof p.action !== "string" || !ACTIONS.has(p.action)) return undefined;
  if (typeof pr.number !== "number" || typeof p.repository?.full_name !== "string") {
    return undefined;
  }
  const author = typeof pr.user?.login === "string" ? pr.user.login : undefined;
  if (!isCopilotLogin(author)) return undefined;

  const body = typeof pr.body === "string" ? pr.body : "";
  const issueNumbers = [...new Set([...body.matchAll(CLOSING_KEYWORD)].map((m) => Number(m[1])))];
  if (issueNumbers.length === 0) return undefined;

  return CopilotPullRequestEvent.create({
    action: p.action as CopilotPullRequestAction,
    repository: p.repository.full_name,
    prNumber: pr.number,
    issueNumbers,
  });
}
