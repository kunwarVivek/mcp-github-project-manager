import type { GitHubRepositoryFactory } from "../../infrastructure/github/GitHubRepositoryFactory";
import type { OctokitInstance } from "../../infrastructure/github/types";
import { Logger } from "../../infrastructure/logger";
import type { ConvergeEffects } from "./ProjectConvergenceService";
import type { TaskCheckoutService } from "./TaskCheckoutService";

const logger = Logger.getInstance();

/** Hidden marker tying a Fix subtask to the parent it was decomposed from. */
const fixMarker = (parent: number): string => `<!-- converge-fix:parent=${parent} -->`;

/** The open Fix subtask carrying `marker`, looked up among the 200 most recently created open issues. */
async function findOpenFixSubtask(
  octokit: OctokitInstance,
  config: { owner: string; repo: string },
  marker: string
): Promise<{ number: number; node_id: string } | undefined> {
  for (let page = 1; page <= 2; page++) {
    const { data } = await octokit.rest.issues.listForRepo({
      owner: config.owner,
      repo: config.repo,
      state: "open",
      sort: "created",
      direction: "desc",
      per_page: 100,
      page,
    });
    const found = data.find((item) => !item.pull_request && item.body?.includes(marker));
    if (found) return { number: found.number, node_id: found.node_id };
    if (data.length < 100) break;
  }
  return undefined;
}

/** Why a convergence settle did not go through the reviewer lifecycle, or undefined when it did. */
async function settleThroughReview(params: {
  checkoutService: Pick<TaskCheckoutService, "approveTask" | "rejectTask">;
  reviewerId?: string;
  issueNumber: number;
  approved: boolean;
  summary?: string;
  feedback?: string;
}): Promise<string | undefined> {
  const taskId = String(params.issueNumber);
  if (!params.reviewerId) {
    return "no reviewer agent is configured for convergence (pass reviewerId)";
  }
  try {
    const result = params.approved
      ? await params.checkoutService.approveTask(params.reviewerId, taskId, params.summary)
      : await params.checkoutService.rejectTask(
          params.reviewerId,
          taskId,
          params.feedback ??
            "Rejected by convergence: the newest work product did not pass validation."
        );
    if (result.success) return undefined;
    logger.warn(`converge: lifecycle ${params.approved ? "approve" : "reject"} refused`, {
      taskId,
      code: result.code,
      message: result.message,
    });
    return result.message;
  } catch (error) {
    logger.warn(`converge: lifecycle ${params.approved ? "approve" : "reject"} threw`, {
      taskId,
      error,
    });
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * The side effects `ProjectConvergenceService.convergeProject` performs on GitHub:
 * settling a task through the reviewer lifecycle (never closing it any other way),
 * creating a "Fix:" subtask, and adding it to the project.
 */
export function createConvergeEffects(deps: {
  factory: GitHubRepositoryFactory;
  checkoutService: Pick<TaskCheckoutService, "approveTask" | "rejectTask">;
  reviewerId?: string;
  addToProject: (projectId: string, nodeId: string) => Promise<void>;
}): ConvergeEffects {
  const { factory, checkoutService, reviewerId } = deps;
  const config = factory.getConfig();
  const octokit = factory.getOctokit();
  return {
    settle: async (issue, outcome) => {
      // Closing and releasing belong to the review lifecycle alone (a different agent, a linked
      // and open PR, the registry review record). Convergence never closes a task itself: when the
      // lifecycle cannot take the verdict the task stays in review and the report says why.
      const refused = await settleThroughReview({
        checkoutService,
        reviewerId,
        issueNumber: issue.number,
        approved: outcome.approved,
        summary: outcome.approved ? outcome.summary : undefined,
        feedback: outcome.approved ? undefined : outcome.findings.join("; "),
      });
      if (outcome.approved) {
        if (refused) {
          throw new Error(`Left #${issue.number} in review: approval was not applied: ${refused}`);
        }
        return;
      }
      if (!refused) return;
      // A failing task stays in review too; the findings are still recorded for the author.
      await octokit.rest.issues.createComment({
        owner: config.owner,
        repo: config.repo,
        issue_number: issue.number,
        body: `## Auto-Rejected by Convergence Loop\n\nFindings:\n${outcome.findings.map((f) => `- ${f}`).join("\n")}\n\nThe task could not be returned through the review lifecycle (${refused}) and is still in review.\n\n**Rejected at:** ${new Date().toISOString()}`,
      });
    },
    createFixSubtask: async (issue, findings) => {
      // Marker-deduped: running the loop again while the Fix subtask is open reuses it.
      const marker = fixMarker(issue.number);
      let sub = await findOpenFixSubtask(octokit, config, marker);
      const reused = sub !== undefined;
      if (!sub) {
        const failing = findings.filter((f) => f.includes("failing"));
        ({ data: sub } = await octokit.rest.issues.create({
          owner: config.owner,
          repo: config.repo,
          title: `Fix: ${failing.join(", ")} in #${issue.number}`,
          body: `**Parent task:** #${issue.number} — ${issue.title}\n\nFix the failing tests identified in the convergence review.\n\n### Findings\n${findings.map((f) => `- ${f}`).join("\n")}\n\n${marker}`,
          labels: issue.labels,
        }));
      }
      // The parent cannot be reworked on until its Fix subtask is done.
      let linkError: string | undefined;
      try {
        const issues = factory.createIssueRepository();
        const existing = await issues.listBlockers(String(issue.number));
        if (!existing.some((edge) => edge.blockingIssueNumber === sub.number)) {
          await issues.addBlocker(String(issue.number), String(sub.number));
        }
      } catch (error) {
        linkError = error instanceof Error ? error.message : String(error);
      }
      return { number: sub.number, nodeId: sub.node_id, reused, linkError };
    },
    addToProject: deps.addToProject,
  };
}
